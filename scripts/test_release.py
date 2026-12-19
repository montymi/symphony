import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
import release  # noqa: E402


def run(name, status='completed', conclusion='success'):
    return {'name': name, 'status': status, 'conclusion': conclusion}


class ReleaseGuard(unittest.TestCase):
    def test_checks_must_exist_finish_and_pass(self):
        self.assertEqual(release.checks_problem([]), 'no checks ran on it')
        self.assertIn('still running: b', release.checks_problem([run('a'), run('b', 'in_progress', None)]))
        self.assertIn('did not pass: b (failure)', release.checks_problem([run('a'), run('b', conclusion='failure')]))
        self.assertIsNone(release.checks_problem([run('a'), run('b', conclusion='skipped')]))

    def test_an_open_run_or_a_held_lock_stops_a_release(self):
        self.assertIsNone(release.busy_problem('noise\n'+json.dumps({'open': [], 'lock': []})+'\n'))
        busy = json.dumps({'open': [{'ticket_id': 30, 'revision': 9}], 'lock': []})
        self.assertIn('in flight (#30 rev 9)', release.busy_problem(busy))
        held = json.dumps({'open': [], 'lock': [{'ticket_id': 30, 'revision': 9}]})
        self.assertIn('lock is held (#30 rev 9)', release.busy_problem(held))

    def test_an_unreadable_store_is_never_read_as_idle(self):
        self.assertIn('could not read', release.busy_problem(''))
        self.assertIn('could not read', release.busy_problem('Error: not logged in'))

    def test_actual_read_only_query_blocks_every_unresolved_state(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)/'runs.sqlite'
            with sqlite3.connect(path) as db:
                db.executescript('CREATE TABLE runs(name TEXT,ticket_id INTEGER,revision INTEGER,state TEXT);'
                                 'CREATE TABLE dispatch_lock(ticket_id INTEGER,revision INTEGER);')
                for i, state in enumerate(['reserved', 'starting', 'running', 'stopping', 'stopped']):
                    db.execute('INSERT INTO runs VALUES(?,?,1,?)', (state, i+1, state))
            query = release.BUSY_QUERY.replace('/identity/symphony-runs/runs.sqlite', str(path))
            output = subprocess.check_output(['node', '-e', query], text=True)
            self.assertEqual({r['state'] for r in json.loads(output)['open']},
                             {'reserved', 'starting', 'running', 'stopping'})
            self.assertIn('in flight', release.busy_problem(output))
            with sqlite3.connect(path) as db:
                db.execute("UPDATE runs SET state='stopped'")
            self.assertIsNone(release.busy_problem(subprocess.check_output(['node', '-e', query], text=True)))
