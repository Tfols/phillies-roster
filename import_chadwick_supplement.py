"""
import_chadwick_supplement.py

Adds pre-modern Phillies players from the Chadwick/Lahman databank
that were missed by the MLB Stats API (typically pre-1920s players).

Your existing players and collection statuses are NOT touched.
Only genuinely new players are inserted.

Usage:
    1. Download the Chadwick databank ZIP from your browser:
         https://github.com/chadwickbureau/baseballdatabank/archive/refs/heads/master.zip
       (or /main.zip if master 404s)

    2. Extract the ZIP anywhere, e.g.:
         C:\\Users\\tomfo\\Downloads\\baseballdatabank-master

    3. Set DATABASE_URL (same as before) then run:
         python import_chadwick_supplement.py "C:\\Users\\tomfo\\Downloads\\baseballdatabank-master"

    You can also pass the ZIP file directly — the script handles both.
"""

import argparse
import csv
import io
import os
import sys
import zipfile
from collections import defaultdict

from app import app
from models import Player, db, format_years

# Position field → abbreviation
POSITION_MAP = {
    'G_p':  'P',  'G_c':  'C',  'G_1b': '1B', 'G_2b': '2B',
    'G_3b': '3B', 'G_ss': 'SS', 'G_lf': 'LF', 'G_cf': 'CF',
    'G_rf': 'RF', 'G_of': 'OF', 'G_dh': 'DH',
}


def primary_position(pos_games: dict) -> str:
    filtered = {k: v for k, v in pos_games.items() if k in POSITION_MAP and v > 0}
    if not filtered:
        return 'UTIL'
    return POSITION_MAP[max(filtered, key=filtered.get)]


# ── CSV loading ────────────────────────────────────────────────────────────────
def read_csv(path: str, filename: str) -> list[dict]:
    """Read the named CSV from anywhere inside a ZIP file or folder."""
    if path.lower().endswith('.zip'):
        with zipfile.ZipFile(path) as z:
            for name in z.namelist():
                if name.split('/')[-1] == filename:
                    with z.open(name) as f:
                        return list(csv.DictReader(io.TextIOWrapper(f, encoding='utf-8')))
    else:
        for root, _, files in os.walk(path):
            if filename in files:
                with open(os.path.join(root, filename), encoding='utf-8', newline='') as f:
                    return list(csv.DictReader(f))
    raise FileNotFoundError(f'{filename} not found in {path}')


def load_chadwick(path: str):
    """Load People.csv and the Phillies rows of Appearances.csv."""
    print(f'  Reading {path}')
    people = {row['playerID']: row for row in read_csv(path, 'People.csv')}
    print(f'  Loaded {len(people):,} people')

    phi = defaultdict(lambda: {'years': [], 'pos': defaultdict(int)})
    for row in read_csv(path, 'Appearances.csv'):
        if row['teamID'] != 'PHI':
            continue
        player = phi[row['playerID']]
        player['years'].append(int(row['yearID']))
        for col in POSITION_MAP:
            player['pos'][col] += int(row.get(col) or 0)

    print(f'  {len(phi):,} unique Phillies in Chadwick')
    return people, phi


# ── Main ───────────────────────────────────────────────────────────────────────
def supplement(databank_path: str):
    with app.app_context():
        db.create_all()

        # Build set of normalised names already in DB
        existing_names = {
            p.full_name.strip().lower()
            for p in Player.query.with_entities(Player.full_name).all()
        }
        existing_player_ids = {
            p.player_id
            for p in Player.query.with_entities(Player.player_id).all()
        }
        print(f'  Database has {len(existing_names):,} players already.')

        print('\n[1/2] Loading Chadwick databank…')
        people, phi = load_chadwick(databank_path)

        print('\n[2/2] Finding new players not already in database…')
        new_records = []
        skipped = 0

        for lahman_id, data in phi.items():
            person = people.get(lahman_id)
            if not person:
                continue

            first = person.get('nameFirst', '').strip()
            last  = person.get('nameLast', '').strip()
            full  = f'{first} {last}'.strip()
            if not full:
                continue

            # Skip if already present (by name or Lahman ID stored as player_id)
            if full.lower() in existing_names:
                skipped += 1
                continue
            if lahman_id in existing_player_ids:
                skipped += 1
                continue

            year_start = min(data['years'])
            year_end   = max(data['years'])

            new_records.append(Player(
                player_id=lahman_id,
                full_name=full,
                position=primary_position(dict(data['pos'])),
                year_start=year_start,
                year_end=year_end,
                years_active=format_years(year_start, year_end),
            ))

        print(f'  {skipped:,} already in database — skipped.')
        print(f'  {len(new_records):,} new players to add.')

        if new_records:
            db.session.add_all(new_records)
            db.session.commit()
            print(f'\n✓ Added {len(new_records):,} historical Phillies players.')
        else:
            print('\n✓ No new players to add — database is already complete!')

        total = Player.query.count()
        print(f'  Total players in database: {total:,}\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(
        description='Supplement Phillies DB with Chadwick/Lahman historical data.'
    )
    parser.add_argument(
        'databank_path',
        help='Path to extracted Chadwick databank folder OR the .zip file itself'
    )
    args = parser.parse_args()

    if not os.path.exists(args.databank_path):
        print(f'ERROR: path not found: {args.databank_path}')
        sys.exit(1)

    supplement(args.databank_path)
