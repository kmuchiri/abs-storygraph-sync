import csv
import io
import os
import sys
import tempfile
import types
import unittest
from unittest.mock import MagicMock, patch

_TMP_DATA_DIR = tempfile.mkdtemp(prefix="abs_sg_test_")
os.environ["DATA_DIR"] = _TMP_DATA_DIR

if "authlib" not in sys.modules:
    try:
        import authlib  # noqa: F401
    except ImportError:
        _authlib = types.ModuleType("authlib")
        _integrations = types.ModuleType("authlib.integrations")
        _flask_client = types.ModuleType("authlib.integrations.flask_client")
        _flask_client.OAuth = MagicMock
        sys.modules["authlib"] = _authlib
        sys.modules["authlib.integrations"] = _integrations
        sys.modules["authlib.integrations.flask_client"] = _flask_client

import app  # noqa: E402


def _mock_resp(status_code=200, url="https://app.thestorygraph.com/", text="", headers=None, cookies=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.url = url
    resp.text = text
    resp.headers = headers or {}
    resp.cookies = cookies or {}
    return resp


class TestStoryGraphSync(unittest.TestCase):
    def setUp(self):
        app._runtime_config.clear()
        app._synced_state.clear()
        app._last_synced.clear()
        app._sg_status.clear()

    def test_is_cloudflare_challenge_header_and_body(self):
        r_hdr = _mock_resp(status_code=403, headers={"cf-mitigated": "challenge"})
        self.assertTrue(app._is_cloudflare_challenge(r_hdr))

        r_body = _mock_resp(status_code=403, text="<html><title>Just a moment...</title></html>")
        self.assertTrue(app._is_cloudflare_challenge(r_body))

        r_ok = _mock_resp(status_code=200, text="<html><title>The StoryGraph</title></html>")
        self.assertFalse(app._is_cloudflare_challenge(r_ok))

    def test_check_auth_distinguishes_blocked_auth_error_and_ok(self):
        client = app.StoryGraphClient("sess")

        with patch.object(
            client._session,
            "get",
            return_value=_mock_resp(
                status_code=403,
                headers={"cf-mitigated": "challenge"},
                text="<title>Just a moment...</title>",
            ),
        ):
            status, detail = client.check_auth()
            self.assertEqual(status, "blocked")
            self.assertIn("Cloudflare", detail)

        with patch.object(
            client._session,
            "get",
            return_value=_mock_resp(
                status_code=200,
                url="https://app.thestorygraph.com/users/sign_in",
                text='<meta name="csrf-token" content="tok">',
            ),
        ):
            status, _ = client.check_auth()
            self.assertEqual(status, "auth_error")

        with patch.object(
            client._session,
            "get",
            return_value=_mock_resp(
                status_code=200,
                url="https://app.thestorygraph.com/",
                text='<meta name="csrf-token" content="tok">',
            ),
        ):
            status, detail = client.check_auth()
            self.assertEqual(status, "ok")
            self.assertEqual(detail, "")

    def test_do_sync_fails_fast_when_blocked(self):
        user_id = "u1"
        app.set_cfg(user_id, {"STORYGRAPH_SESSION": "sess"})
        books = [
            {"title": "Book A", "author": "Author A", "isbn": "", "progress_percent": 10.0, "current_minutes": 10.0, "is_finished": False},
            {"title": "Book B", "author": "Author B", "isbn": "", "progress_percent": 0.0, "current_minutes": 0.0, "is_finished": False},
        ]
        with patch.object(app.StoryGraphClient, "check_auth", return_value=("blocked", "Blocked by Cloudflare")), \
             patch.object(app.StoryGraphClient, "search_book") as mock_search:
            results = app.do_sync(user_id, books)
            mock_search.assert_not_called()
            self.assertEqual([r["status"] for r in results], ["blocked", "blocked"])
            self.assertEqual(app._get_sg_status(user_id)["status"], "blocked")

    def test_record_synced_minutes_skips_failed_or_blocked(self):
        user_id = "u2"
        books = [
            {"title": "OK Book", "current_minutes": 42.0},
            {"title": "Blocked Book", "current_minutes": 50.0},
            {"title": "Missing Book", "current_minutes": 30.0},
        ]
        results = [
            {"title": "OK Book", "status": "success"},
            {"title": "Blocked Book", "status": "blocked"},
            {"title": "Missing Book", "status": "not_found"},
        ]
        app._record_synced_minutes(user_id, books, results)
        self.assertEqual(app._last_synced[user_id], {"OK Book": 42.0})

    def test_clean_title_and_search_fallback_order(self):
        self.assertEqual(app._clean_title("48 Laws of Power (Unabridged)"), "48 Laws of Power")
        self.assertEqual(
            app._clean_title("Don't Believe Everything You Think (Expanded Edition) (Unabridged)"),
            "Don't Believe Everything You Think",
        )
        self.assertEqual(
            app._clean_title("Boundaries, Updated and Expanded Edition (Unabridged)"),
            "Boundaries",
        )
        self.assertEqual(
            app._base_title("Bad Blood: Secrets and Lies in a Silicon Valley Startup"),
            "Bad Blood",
        )

        client = app.StoryGraphClient("sess")
        calls = []

        def fake_search_once(term):
            calls.append(term)
            return "book-123" if term == "Bad Blood John Carreyrou" else None

        with patch.object(client, "_search_once", side_effect=fake_search_once):
            book_id = client.search_book(
                "Bad Blood: Secrets and Lies in a Silicon Valley Startup (Unabridged)",
                "John Carreyrou",
                isbn="9781524731656",
            )
        self.assertEqual(book_id, "book-123")
        self.assertEqual(
            calls,
            [
                "9781524731656",
                "Bad Blood: Secrets and Lies in a Silicon Valley Startup John Carreyrou",
                "Bad Blood John Carreyrou",
            ],
        )

    def test_do_sync_reuses_cached_book_id(self):
        user_id = "u3"
        app.set_cfg(user_id, {"STORYGRAPH_SESSION": "sess"})
        app._synced_state[user_id] = {
            "In Cold Blood": {"pct": 0.2, "status": "currently-reading", "book_id": "sg-icb-1"}
        }
        books = [
            {
                "title": "In Cold Blood",
                "author": "Truman Capote",
                "isbn": "",
                "progress_percent": 7.0,
                "current_minutes": 60.0,
                "is_finished": False,
            }
        ]
        with patch.object(app.StoryGraphClient, "check_auth", return_value=("ok", "")), \
             patch.object(app.StoryGraphClient, "search_book") as mock_search, \
             patch.object(app.StoryGraphClient, "ensure_status", return_value=(True, True, "")) as mock_status, \
             patch.object(app.StoryGraphClient, "update_progress", return_value=True) as mock_prog:
            results = app.do_sync(user_id, books)
            mock_search.assert_not_called()
            mock_status.assert_called_once_with("sg-icb-1", "currently-reading")
            mock_prog.assert_called_once_with("sg-icb-1", 7.0, html="")
            self.assertEqual(results[0]["status"], "success")
            self.assertEqual(app._synced_state[user_id]["In Cold Blood"]["book_id"], "sg-icb-1")

    def test_build_storygraph_csv(self):
        books = [
            {
                "title": "1984 (Unabridged)",
                "author": "George Orwell",
                "isbn": "9781782115366",
                "progress_percent": 57.4,
                "is_finished": False,
                "finished_at": None,
            },
            {
                "title": "I Am Not a Robot",
                "author": "Someone",
                "isbn": "",
                "progress_percent": 100.0,
                "is_finished": True,
                "finished_at": 1735603200000,
            },
            {
                "title": "48 Laws of Power (Unabridged)",
                "author": "Robert Greene",
                "isbn": "",
                "progress_percent": 0.0,
                "is_finished": False,
                "finished_at": None,
            },
        ]
        csv_text = app._build_storygraph_csv(books)
        rows = list(csv.DictReader(io.StringIO(csv_text)))
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["Title"], "1984")
        self.assertEqual(rows[0]["ISBN13"], "9781782115366")
        self.assertEqual(rows[0]["Exclusive Shelf"], "currently-reading")
        self.assertIn("57.4%", rows[0]["Private Notes"])
        self.assertEqual(rows[1]["Exclusive Shelf"], "read")
        self.assertEqual(rows[1]["Date Read"], "2024/12/31")
        self.assertEqual(rows[2]["Title"], "48 Laws of Power")
        self.assertEqual(rows[2]["Exclusive Shelf"], "to-read")

    def test_extension_endpoints_auth_pending_and_report(self):
        user = app.create_user(username="extuser", password="pw", is_admin=True)
        uid = user["id"]
        app.set_cfg(uid, {"ABS_URL": "http://abs.local", "ABS_TOKEN": "tok", "SYNC_SCOPE": "library"})
        ext_token = app.get_or_create_extension_token(uid)
        client = app.app.test_client()

        # Unauthenticated request returns 401 JSON
        r_unauth = client.get("/api/ext/pending")
        self.assertEqual(r_unauth.status_code, 401)

        fake_books = [
            {
                "title": "48 Laws of Power (Unabridged)",
                "author": "Robert Greene",
                "isbn": "",
                "asin": "",
                "progress_percent": 0.0,
                "current_minutes": 0.0,
                "duration_minutes": 1000.0,
                "is_finished": False,
                "finished_at": None,
            },
            {
                "title": "Already Synced",
                "author": "Author",
                "isbn": "",
                "asin": "",
                "progress_percent": 100.0,
                "current_minutes": 100.0,
                "duration_minutes": 100.0,
                "is_finished": True,
                "finished_at": None,
            },
        ]
        app._synced_state[uid] = {"Already Synced": {"pct": 100.0, "status": "read", "book_id": "sg-old"}}

        headers = {"Authorization": f"Bearer {ext_token}"}
        with patch.object(app, "get_abs_books", return_value=fake_books):
            r_pending = client.get("/api/ext/pending", headers=headers)
        self.assertEqual(r_pending.status_code, 200)
        data = r_pending.get_json()
        self.assertEqual(data["total_books"], 2)
        self.assertEqual(len(data["pending"]), 1)
        self.assertEqual(data["pending"][0]["clean_title"], "48 Laws of Power")
        self.assertEqual(data["pending"][0]["target_status"], "to-read")

        r_report = client.post(
            "/api/ext/report",
            headers=headers,
            json={
                "sg_status": "ok",
                "sg_error": "",
                "results": [
                    {
                        "title": "48 Laws of Power (Unabridged)",
                        "status": "success",
                        "book_id": "sg-48",
                        "target_status": "to-read",
                        "progress_percent": 0.0,
                        "current_minutes": 0.0,
                    }
                ],
            },
        )
        self.assertEqual(r_report.status_code, 200)
        self.assertEqual(app._synced_state[uid]["48 Laws of Power (Unabridged)"]["book_id"], "sg-48")
        self.assertEqual(app._get_sg_status(uid)["status"], "ok")


if __name__ == "__main__":
    unittest.main()
