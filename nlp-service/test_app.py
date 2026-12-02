import unittest
from app import app, classify_sentiment, preprocess_text


class TestPythonNlpService(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_preprocess_cleans_html_urls_and_whitespace(self):
        raw = "  <p>Great &amp; helpful policy!</p>\nVisit https://example.org/docs   now.  "
        cleaned = preprocess_text(raw)
        self.assertEqual(cleaned, "Great & helpful policy! Visit now.")

    def test_classify_positive_negative_and_neutral(self):
        pos = classify_sentiment("This hybrid policy is very supportive and effective!")
        neg = classify_sentiment("The rollout timeline is confusing and frustrating.")
        neu = classify_sentiment("The policy applies to full-time employees starting Monday.")

        self.assertEqual(pos["sentiment"], "POSITIVE")
        self.assertEqual(neg["sentiment"], "NEGATIVE")
        self.assertEqual(neu["sentiment"], "NEUTRAL")
        self.assertEqual(pos["engine"], "python-vader")

    def test_classify_handles_negation(self):
        negated = classify_sentiment("This policy is not good at all.")
        self.assertEqual(negated["sentiment"], "NEGATIVE")

    def test_classify_empty_after_cleaning(self):
        res = classify_sentiment("<br/> https://example.org   ")
        self.assertEqual(res["sentiment"], "NEUTRAL")
        self.assertEqual(res["cleaned_text"], "")

    def test_health_endpoint(self):
        resp = self.client.get("/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["library"], "vaderSentiment")

    def test_sentiment_endpoint_accepts_text_and_feedback(self):
        r1 = self.client.post("/sentiment", json={"text": "Clear and fair guidelines!"})
        r2 = self.client.post("/sentiment", json={"feedback": "Too rigid and unhelpful."})
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.get_json()["sentiment"], "POSITIVE")
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.get_json()["sentiment"], "NEGATIVE")

    def test_sentiment_endpoint_rejects_missing_text(self):
        resp = self.client.post("/sentiment", json={})
        self.assertEqual(resp.status_code, 400)

    def test_batch_endpoint(self):
        resp = self.client.post(
            "/sentiment/batch",
            json={"texts": ["I love this update.", "Terrible and frustrating policy changes."]},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["count"], 2)
        self.assertEqual(data["results"][0]["sentiment"], "POSITIVE")
        self.assertEqual(data["results"][1]["sentiment"], "NEGATIVE")


if __name__ == "__main__":
    unittest.main()
