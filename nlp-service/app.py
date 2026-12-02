"""
PotentPolicy Python NLP Microservice
------------------------------------
Provides text cleaning/pre-processing and sentiment polarity classification
using VADER (vaderSentiment) over a lightweight Flask REST API.
"""

import html
import os
import re
from flask import Flask, jsonify, request
from flask_cors import CORS
from vaderSentiment.vaderSentiment import SentimentIntensityAnalyzer

app = Flask(__name__)
CORS(app)

analyzer = SentimentIntensityAnalyzer()

HTML_TAG_RE = re.compile(r"<[^>]+>")
URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
WHITESPACE_RE = re.compile(r"\s+")


def preprocess_text(raw_text: str) -> str:
    """Clean and normalize raw English stakeholder feedback before analysis."""
    if not isinstance(raw_text, str):
        return ""
    text = html.unescape(raw_text)
    text = HTML_TAG_RE.sub(" ", text)
    text = URL_RE.sub(" ", text)
    text = CONTROL_CHAR_RE.sub(" ", text)
    text = WHITESPACE_RE.sub(" ", text).strip()
    return text


def classify_sentiment(raw_text: str) -> dict:
    """Pre-process feedback and classify polarity into POSITIVE, NEGATIVE, or NEUTRAL."""
    cleaned = preprocess_text(raw_text)
    if not cleaned:
        return {
            "sentiment": "NEUTRAL",
            "label": "NEUTRAL",
            "compound": 0.0,
            "scores": {"neg": 0.0, "neu": 1.0, "pos": 0.0, "compound": 0.0},
            "cleaned_text": "",
            "engine": "python-vader",
            "status": "COMPLETED",
        }

    scores = analyzer.polarity_scores(cleaned)
    compound = float(scores.get("compound", 0.0))

    if compound >= 0.05:
        sentiment = "POSITIVE"
    elif compound <= -0.05:
        sentiment = "NEGATIVE"
    else:
        sentiment = "NEUTRAL"

    return {
        "sentiment": sentiment,
        "label": sentiment,
        "compound": round(compound, 4),
        "scores": scores,
        "cleaned_text": cleaned,
        "engine": "python-vader",
        "status": "COMPLETED",
    }


@app.get("/health")
def health():
    """Health check endpoint for the Python NLP microservice."""
    port = int(os.environ.get("NLP_PORT", 5001))
    return jsonify(
        {
            "status": "ok",
            "service": "potentpolicy-nlp",
            "engine": "python-vader",
            "library": "vaderSentiment",
            "port": port,
        }
    )


@app.post("/sentiment")
def sentiment_endpoint():
    """Classify a single open-text comment payload ({ text } or { feedback })."""
    payload = request.get_json(silent=True) or {}
    raw_text = payload.get("text")
    if raw_text is None:
        raw_text = payload.get("feedback")

    if not isinstance(raw_text, str):
        return (
            jsonify(
                {
                    "error": "Request JSON must include a string 'text' or 'feedback' field."
                }
            ),
            400,
        )

    return jsonify(classify_sentiment(raw_text)), 200


@app.post("/sentiment/batch")
def sentiment_batch_endpoint():
    """Classify a list of open-text comments ({ texts: [...] })."""
    payload = request.get_json(silent=True) or {}
    texts = payload.get("texts")

    if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
        return (
            jsonify(
                {"error": "Request JSON must include 'texts' as a list of strings."}
            ),
            400,
        )

    results = [classify_sentiment(t) for t in texts]
    return (
        jsonify(
            {
                "results": results,
                "count": len(results),
                "engine": "python-vader",
            }
        ),
        200,
    )


if __name__ == "__main__":
    port = int(os.environ.get("NLP_PORT", 5001))
    print(f"PotentPolicy Python NLP Service (vaderSentiment) listening on port {port}")
    app.run(host="0.0.0.0", port=port, debug=False)
