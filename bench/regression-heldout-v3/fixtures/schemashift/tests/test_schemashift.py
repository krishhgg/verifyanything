import os
import shutil
import sqlite3
import tempfile
import unittest

from schemashift import core

EXAMPLES = os.path.join(os.path.dirname(__file__), "..", "examples", "migrations")


class SchemashiftTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.db = os.path.join(self.dir, "app.db")
        self.migrations = os.path.join(self.dir, "migrations")
        shutil.copytree(EXAMPLES, self.migrations)

    def tearDown(self):
        shutil.rmtree(self.dir)

    def test_up_applies_every_migration_in_order(self):
        ran = core.up(self.db, self.migrations, log=lambda *_: None)
        self.assertEqual(ran, ["0001_create_users.sql", "0002_add_email.sql", "0003_seed_admin.sql"])
        with sqlite3.connect(self.db) as conn:
            self.assertEqual(conn.execute("SELECT name, email FROM users").fetchall(), [("Admin", "admin@example.com")])

    def test_up_twice_applies_nothing_the_second_time(self):
        core.up(self.db, self.migrations, log=lambda *_: None)
        self.assertEqual(core.up(self.db, self.migrations, log=lambda *_: None), [])

    def test_status(self):
        core.up(self.db, self.migrations, log=lambda *_: None)
        rows = core.status(self.db, self.migrations)
        self.assertEqual([r["applied"] for r in rows], [True, True, True])

    def test_down_reverts_the_seed(self):
        core.up(self.db, self.migrations, log=lambda *_: None)
        self.assertEqual(core.down(self.db, self.migrations, log=lambda *_: None), "0003_seed_admin.sql")
        with sqlite3.connect(self.db) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM users").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
