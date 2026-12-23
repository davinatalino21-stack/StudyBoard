import tempfile
import unittest
from pathlib import Path

from server import BoardStore, valid_coordinate, youtube_video_id


class BoardStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.path = Path(self.temp_dir.name) / "board.json"
        self.store = BoardStore(self.path)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_add_move_delete_card(self):
        card = self.store.add_element("text", "Minha anotação", x=10, y=20)
        self.assertEqual(card["type"], "text")
        moved = self.store.move_element(card["id"], 55, 70)
        self.assertEqual((moved["x"], moved["y"]), (55, 70))
        self.store.delete_element(card["id"])
        self.assertEqual(self.store.get_state()["elements"], [])

    def test_state_persists_between_store_instances(self):
        self.store.add_element("formula", r"x^2 + y^2 = z^2", label="Pitágoras")
        restored = BoardStore(self.path)
        self.assertEqual(len(restored.get_state()["elements"]), 1)
        self.assertEqual(restored.get_state()["elements"][0]["label"], "Pitágoras")

    def test_replace_state_updates_revision(self):
        result = self.store.replace_state({
            "elements": [{"id": "card_1", "type": "text", "x": 0, "y": 0, "content": "Oi"}],
            "strokes": [],
            "view": {"x": 10, "y": 20, "scale": 1.25},
        })
        self.assertEqual(result["revision"], 1)
        self.assertEqual(result["view"]["scale"], 1.25)

    def test_replace_state_without_view_preserves_shared_legacy_view(self):
        self.store.replace_state({
            "elements": [],
            "strokes": [],
            "view": {"x": 25, "y": -40, "scale": 1.5},
        })
        result = self.store.replace_state({
            "elements": [{"id": "card_2", "type": "text", "x": 1, "y": 2, "content": "Sync"}],
            "strokes": [],
        })
        self.assertEqual(result["view"], {"x": 25.0, "y": -40.0, "scale": 1.5})
        self.assertEqual(result["elements"][0]["id"], "card_2")

    def test_clear_removes_cards_and_strokes(self):
        self.store.add_element("text", "Apagar")
        self.store.replace_state({
            "elements": self.store.get_state()["elements"],
            "strokes": [{"id": "stroke_1", "points": [{"x": 1, "y": 2}]}],
            "view": {"x": 0, "y": 0, "scale": 1},
        })
        self.store.clear()
        current = self.store.get_state()
        self.assertEqual(current["elements"], [])
        self.assertEqual(current["strokes"], [])

    def test_rejects_invalid_coordinate(self):
        with self.assertRaises(ValueError):
            valid_coordinate(float("nan"), "x")

    def test_youtube_url_validation(self):
        self.assertEqual(youtube_video_id("https://youtu.be/abcDEF_1234"), "abcDEF_1234")
        with self.assertRaises(ValueError):
            youtube_video_id("https://example.com/not-a-video")


if __name__ == "__main__":
    unittest.main()
