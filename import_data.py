"""
MLB player import. Safe to re-run: players are updated in place, never deleted, so
collection statuses, birth dates, and Chadwick-supplement players are preserved.

Source: MLB Stats API — fetches every Phillies roster season by season (1883–present).
No external file downloads required.

Run locally:
    $env:DATABASE_URL="postgresql://..."
    python import_data.py

Set DATABASE_URL in your environment before running.
"""

import time
from datetime import date

import requests

from app import app
from models import Player, db, format_years

# ── Constants ──────────────────────────────────────────────────────────────────
MLB_ROSTER_URL = (
    'https://statsapi.mlb.com/api/v1/teams/143/roster'
    '?rosterType=fullRoster&season={year}&hydrate=person(stats(type=career))'
)
MLB_PHOTO_URL = (
    'https://img.mlbstatic.com/mlb-photos/image/upload/'
    'd_people:generic:headshot:67:current.png/'
    'w_213,q_auto:best/v1/people/{mlbam_id}/headshot/67/current'
)

FIRST_YEAR   = 1883
CURRENT_YEAR = date.today().year


# ── Fetch all Phillies by season ───────────────────────────────────────────────
def fetch_all_phillies() -> dict[int, dict]:
    """
    Query MLB Stats API for every Phillies season 1883–CURRENT_YEAR.
    Returns a dict keyed by MLBAM person_id.
    Note: the API has complete data from ~1920s onward; pre-1920 may be sparse.
    """
    players: dict[int, dict] = {}
    seasons_with_data = 0
    failed_years = []

    total = CURRENT_YEAR - FIRST_YEAR + 1
    print(f'  Querying {total} seasons ({FIRST_YEAR}–{CURRENT_YEAR})…')
    print('  Progress: ', end='', flush=True)

    for i, year in enumerate(range(FIRST_YEAR, CURRENT_YEAR + 1)):
        # Progress dot every 10 years
        if i % 10 == 0:
            print(f'{year}', end=' ', flush=True)

        try:
            r = requests.get(
                MLB_ROSTER_URL.format(year=year),
                timeout=15,
                headers={'User-Agent': 'phillies-roster-import/1.0'},
            )
            r.raise_for_status()
            roster = r.json().get('roster', [])
            if not roster:
                continue

            seasons_with_data += 1
            for entry in roster:
                pid  = entry['person']['id']
                name = entry['person']['fullName']
                pos  = (entry.get('position') or {}).get('abbreviation', 'UTIL')

                if pid not in players:
                    players[pid] = {
                        'mlb_id':    pid,
                        'full_name': name,
                        'position':  pos,
                        'years':     [],
                    }
                players[pid]['years'].append(year)

        except requests.RequestException as e:
            failed_years.append(year)
            print(f'\n    Warning {year}: {e}')

        # Be a polite API client — tiny pause every 20 requests
        if i % 20 == 19:
            time.sleep(0.3)

    print()  # newline after progress
    print(f'  Got data for {seasons_with_data} seasons, '
          f'{len(players):,} unique players found.')
    if failed_years:
        print(f'  WARNING: could not fetch {failed_years}. Re-run to pick them up.')
    return players


# ── Write to database ──────────────────────────────────────────────────────────
def import_all():
    with app.app_context():
        db.create_all()

        print('\n[1/2] Fetching all Phillies players from MLB Stats API…')
        fetched = fetch_all_phillies()

        print('\n[2/2] Updating database…')
        by_mlb_id, by_name = {}, {}
        for p in Player.query:
            if p.mlb_id:
                by_mlb_id[p.mlb_id] = p
            else:
                by_name[p.full_name.lower()] = p   # Chadwick-supplement players

        inserted = 0
        for mlb_id, data in fetched.items():
            first, last = min(data['years']), max(data['years'])

            player = by_mlb_id.get(mlb_id)
            if not player:
                # The API may now know a player we only had from Chadwick. Require
                # overlapping years so two men with the same name aren't merged.
                match = by_name.get(data['full_name'].lower())
                if match and match.year_start <= last and match.year_end >= first:
                    player = match
            if not player:
                player = Player(player_id=f'mlb{mlb_id}', year_start=first, year_end=last)
                db.session.add(player)
                inserted += 1

            player.mlb_id     = mlb_id
            player.full_name  = data['full_name']
            player.position   = data['position']
            player.photo_url  = MLB_PHOTO_URL.format(mlbam_id=mlb_id)
            # Only ever widen the range: a season that failed to download must not
            # shorten a career we already have on record.
            player.year_start = min(player.year_start or first, first)
            player.year_end   = max(player.year_end or last, last)
            player.years_active = format_years(player.year_start, player.year_end)

        db.session.commit()
        print(f'\n✓ {inserted:,} players added, {len(fetched) - inserted:,} updated.')


if __name__ == '__main__':
    import_all()
