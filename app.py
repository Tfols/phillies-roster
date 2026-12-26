import os
import secrets
from datetime import timedelta
from functools import wraps

from authlib.integrations.flask_client import OAuth
from dotenv import load_dotenv
from flask import (
    Flask,
    flash,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from werkzeug.middleware.proxy_fix import ProxyFix

from models import VALID_STATUSES, MinorPlayer, Player, db

load_dotenv()   # local development only; real environment variables take precedence

app = Flask(__name__)

# Railway terminates TLS at its edge and forwards as plain HTTP — without
# ProxyFix, url_for(_external=True) builds http:// URLs, which Google
# rejects as a redirect_uri mismatch. ProxyFix reads X-Forwarded-Proto
# from the Railway proxy so generated URLs are correctly https://.
app.wsgi_app = ProxyFix(app.wsgi_app, x_proto=1, x_host=1)

# ── Configuration ─────────────────────────────────────────────────────────────
_db_url = os.environ.get('DATABASE_URL', 'postgresql://localhost/phillies')
# Name the driver explicitly. SQLAlchemy 2.1 made psycopg (v3) the default for a bare
# postgresql:// URL, but this app ships psycopg2-binary. Without this, a fresh build
# that pulls SQLAlchemy 2.1 crashes at startup with "No module named 'psycopg'".
if _db_url.startswith('postgres://'):
    _db_url = _db_url.replace('postgres://', 'postgresql+psycopg2://', 1)
elif _db_url.startswith('postgresql://'):
    _db_url = _db_url.replace('postgresql://', 'postgresql+psycopg2://', 1)

app.config['SQLALCHEMY_DATABASE_URI']  = _db_url
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
# This repo is public, so a hardcoded fallback key would let anyone forge a login.
# A random one is safe, but sessions end on restart and aren't shared between workers.
app.secret_key = os.environ.get('SECRET_KEY')
if not app.secret_key:
    app.logger.warning('SECRET_KEY is not set; using a temporary random key.')
    app.secret_key = secrets.token_hex(32)
app.permanent_session_lifetime = timedelta(days=30)

# Comma-separated list of Google emails allowed to sign in
ALLOWED_EMAILS = {
    e.strip().lower()
    for e in os.environ.get('ALLOWED_EMAILS', '').split(',')
    if e.strip()
}

# OAuth setup — Google
oauth = OAuth(app)
oauth.register(
    name='google',
    client_id=os.environ.get('GOOGLE_CLIENT_ID', '').strip(),
    client_secret=os.environ.get('GOOGLE_CLIENT_SECRET', '').strip(),
    server_metadata_url='https://accounts.google.com/.well-known/openid-configuration',
    client_kwargs={'scope': 'openid email profile'},
)

db.init_app(app)


def asset_url(filename):
    static_path = os.path.join(app.static_folder, filename)
    try:
        version = int(os.path.getmtime(static_path))
    except OSError:
        version = 0
    return url_for('static', filename=filename, v=version)


@app.context_processor
def inject_asset_url():
    return {'asset_url': asset_url}


@app.after_request
def set_cache_headers(response):
    if request.endpoint == 'static':
        filename = (request.view_args or {}).get('filename', '')
        if filename.endswith(('.css', '.js', '.json')):
            response.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
            response.headers['Pragma'] = 'no-cache'
            response.headers['Expires'] = '0'
    return response


# ── Auth ──────────────────────────────────────────────────────────────────────
def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        # Checked on every request so removing an email from ALLOWED_EMAILS
        # also locks out sessions that are already signed in.
        if session.get('user_email') not in ALLOWED_EMAILS:
            if request.path.startswith('/api/'):
                return jsonify({'error': 'Not signed in'}), 401
            return redirect(url_for('login'))
        return f(*args, **kwargs)
    return decorated


@app.route('/login')
def login():
    return render_template('login.html')


@app.route('/auth/google')
def auth_google():
    redirect_uri = url_for('auth_callback', _external=True)
    return oauth.google.authorize_redirect(redirect_uri)


@app.route('/auth/callback')
def auth_callback():
    try:
        token = oauth.google.authorize_access_token()
    except Exception:
        app.logger.exception('Google sign-in failed')
        flash('Sign-in failed. Please try again.')
        return redirect(url_for('login'))

    userinfo = token.get('userinfo') or {}
    email = (userinfo.get('email') or '').lower()

    if not email or email not in ALLOWED_EMAILS:
        flash('This Google account is not authorized.')
        return redirect(url_for('login'))

    session.permanent = True
    session['user_email'] = email
    return redirect(url_for('index'))


@app.route('/logout')
def logout():
    session.clear()
    return redirect(url_for('login'))


# ── Pages ──────────────────────────────────────────────────────────────────────
@app.route('/')
@login_required
def index():
    return render_template('roster.html')


# ── API ───────────────────────────────────────────────────────────────────────
def save_status(model, player_id):
    player = db.get_or_404(model, player_id)
    data   = request.get_json(silent=True)
    status = data.get('status') if isinstance(data, dict) else None
    if status not in VALID_STATUSES:
        return jsonify({'error': 'Invalid status'}), 400
    player.collection_status = status
    db.session.commit()
    return jsonify(player.to_dict())


@app.route('/api/players')
@login_required
def get_players():
    players = Player.query.order_by(Player.full_name).all()
    return jsonify([p.to_dict() for p in players])


@app.route('/api/players/<int:player_id>/status', methods=['PATCH'])
@login_required
def update_status(player_id):
    return save_status(Player, player_id)


@app.route('/api/minors')
@login_required
def get_minors():
    players = (MinorPlayer.query
               .filter_by(is_mlb_duplicate=False)
               .order_by(MinorPlayer.full_name)
               .all())
    return jsonify([p.to_dict() for p in players])


@app.route('/api/minors/<int:player_id>/status', methods=['PATCH'])
@login_required
def update_minor_status(player_id):
    return save_status(MinorPlayer, player_id)


# ── Bootstrap: create any missing tables on first request ─────────────────────
_db_ready = False


@app.before_request
def _init_db():
    global _db_ready
    if not _db_ready:
        db.create_all()   # creates any missing tables (Affiliate, MinorPlayer)
        # Migrate players table: add birth_date column if it was missing from
        # the original schema (added in the minor-league feature update).
        try:
            with db.engine.connect() as conn:
                missing = conn.execute(db.text(
                    "SELECT 1 FROM information_schema.columns "
                    "WHERE table_name='players' AND column_name='birth_date'"
                )).fetchone() is None
                if missing:
                    conn.execute(db.text('ALTER TABLE players ADD COLUMN birth_date DATE'))
                    conn.commit()
                    print('Schema migration: added birth_date column to players.')
        except Exception as e:
            print(f'WARNING: birth_date migration failed (non-fatal): {e}')
        _db_ready = True


if __name__ == '__main__':
    port = int(os.environ.get('PORT', '5000'))
    app.run(host='0.0.0.0', port=port, debug=False)
