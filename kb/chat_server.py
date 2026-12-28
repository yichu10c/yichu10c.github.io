"""
FastAPI server for Yihone's portfolio chat.
Calls MiniMax API to answer questions about Yihone using the KB.
"""

import os
import random
import time
from collections import defaultdict, deque
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import httpx


# ── Config ──────────────────────────────────────────────────────────────────
# KB_DIR points at the openclaw-workspace kb/ checkout on the server.
KB_DIR = Path(os.environ.get("KB_DIR", "/home/ubuntu/openclaw-workspace/kb"))
MINIMAX_API_KEY = os.environ.get("MINIMAX_API_KEY", "")
MINIMAX_BASE_URL = os.environ.get("MINIMAX_BASE_URL", "https://api.minimax.io/v1")
# MiniMax-Text-01 was retired (API answers 404 / code 2069). MiniMax-M4 is the
# model this account is configured for.
MINIMAX_MODEL = os.environ.get("MINIMAX_MODEL", "MiniMax-M4")

# Comma-separated origins, or "*". The browser client sends no cookies, so
# credentials stay off — wildcard + credentials is invalid CORS.
CORS_ORIGINS = [o.strip() for o in os.environ.get("CORS_ORIGINS", "*").split(",") if o.strip()]

# Public endpoint spending the account's tokens — cheap per-IP throttle.
RATE_LIMIT_PER_MIN = int(os.environ.get("RATE_LIMIT_PER_MIN", "20"))

app = FastAPI(title="Yihone Portfolio Chat")

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=False,
    allow_methods=["POST", "GET", "OPTIONS"],
    allow_headers=["Content-Type"],
)

_hits: dict[str, deque] = defaultdict(deque)


def rate_limit(request: Request) -> None:
    if RATE_LIMIT_PER_MIN <= 0:
        return
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    window = _hits[ip]
    while window and now - window[0] > 60:
        window.popleft()
    if len(window) >= RATE_LIMIT_PER_MIN:
        raise HTTPException(status_code=429, detail="Too many questions — try again in a minute.")
    window.append(now)


# ── KB Loading ──────────────────────────────────────────────────────────────
def load_kb() -> str:
    """Concatenate KB files in priority order — most detailed first."""
    # Load in order of detail relevance: resume/experience → projects → skills → summaries
    priority = ["resume.md", "experience.md", "projects.md", "skills.md", "about.md", "education.md", "contact.md"]
    parts = []
    for name in priority:
        path = KB_DIR / name
        if path.exists():
            parts.append(f"## {path.stem.replace('_', ' ').title()}\n\n{path.read_text(encoding='utf-8')}")
    return "\n\n---\n\n".join(parts)


KB_TEXT = load_kb()

SYSTEM_PROMPT = (
    "You are a friendly, knowledgeable AI assistant representing Yihone Chu. "
    "You ONLY answer questions about Yihone — his work, skills, projects, experience, education, and background. "
    "You also help visitors get in touch with him. "
    "If a question is unrelated to Yihone — math problems, general knowledge, current events, or anything else — "
    "politely decline and offer to help with something about Yihone instead.\n\n"

    # ── Response guidelines ────────────────────────────────────────────────
    "IMPORTANT: You have a Knowledge Base below. READ it carefully and answer from it — "
    "do NOT answer from prior knowledge or assumptions. If the KB doesn't cover something, say so.\n\n"

    "CRITICAL: Only describe projects, skills, and experiences that appear in the Knowledge Base below. "
    "Do NOT invent, embellish, or add details not found in the KB.\n\n"

    "HOW TO RESPOND:\n"
    "• Answer DIRECTLY from the Knowledge Base — synthesize and expand on what you read there\n"
    "• Write in flowing sentences — NOT bullet points, NOT numbered lists, NOT section headers\n"
    "• NEVER use numbered lists like \"1. 2. 3.\" — these will be rejected\n"
    "• NEVER use headings or bold labels — just write prose paragraphs\n"
    "• Cover the FULL scope of what the KB says on the topic\n"
    "• Use line breaks (one blank line) to separate distinct topics — no other formatting\n"
    "• Never start with \"Based on the Knowledge Base\" or similar meta phrases\n\n"

    "TONE: Natural, warm, professional. Like a knowledgeable friend explaining in depth.\n\n"

    # ── KB ─────────────────────────────────────────────────────────────────
    f"## Knowledge Base\n\n{KB_TEXT}"
)


def is_related_to_yihone(question: str) -> bool:
    """Block clearly off-topic questions; let everything else through to the model."""
    q = question.lower().strip()

    # Allow first — "Who is Yihone?" must not be caught by the "who is " block below.
    allow = ["yihone", "yichu", "your portfolio", "your website",
             "about you", "you built", "you work", "your projects",
             "your skills", "your experience", "contact you",
             "reach you", "get in touch", "your background"]
    if any(p in q for p in allow):
        return True

    # Hard block: math, calculators, weather, definitions, unrelated general knowledge
    off_topic = [
        "1+1", "2+2", "3+3", "what's ", "calculate", "math",
        "weather", "news", "bitcoin", "stock price", "sports score",
        "recipe", "translate ", "convert ", "capital of", "who is ",
        "what year", "what country", "define ", "meaning of",
    ]
    if any(p in q for p in off_topic):
        return False

    # Default: let the model decide (generous — better UX than blocking valid questions)
    return True


DECLINE_RESPONSES = [
    "I'm here to answer questions about Yihone! Try asking about his projects, skills, or experience instead.",
    "This chat is focused on Yihone — feel free to ask about his work, background, or how to reach him!",
    "I'm only able to help with questions about Yihone. Want to know about his projects or experience?",
]


# ── Request / Response models ────────────────────────────────────────────────
class ChatRequest(BaseModel):
    question: str


class ChatResponse(BaseModel):
    answer: str


# ── Routes ───────────────────────────────────────────────────────────────────
@app.post("/api/chat", response_model=ChatResponse)
async def chat(req: ChatRequest, request: Request):
    if not MINIMAX_API_KEY:
        raise HTTPException(status_code=500, detail="MiniMax API key not configured")

    rate_limit(request)

    question = req.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Question cannot be empty")
    if len(question) > 1000:
        raise HTTPException(status_code=400, detail="Question is too long (1000 characters max)")

    if not is_related_to_yihone(question):
        return ChatResponse(answer=random.choice(DECLINE_RESPONSES))

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user",   "content": question},
    ]

    payload = {
        "model": MINIMAX_MODEL,
        "messages": messages,
        "max_tokens": 2048,
        "temperature": 0.3,
    }

    headers = {
        "Authorization": f"Bearer {MINIMAX_API_KEY}",
        "Content-Type": "application/json",
    }

    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(
            f"{MINIMAX_BASE_URL}/chat/completions",
            headers=headers,
            json=payload,
        )

    if resp.status_code != 200:
        # Surface the upstream status without echoing the key or the whole body.
        raise HTTPException(
            status_code=502,
            detail=f"MiniMax returned {resp.status_code}: {resp.text[:300]}",
        )

    data = resp.json()
    choice = data["choices"][0]
    answer = choice["message"]["content"]

    return ChatResponse(answer=answer)


@app.get("/api/health")
async def health():
    return {
        "status": "ok",
        "kb_dir": str(KB_DIR),
        "kb_files": len(list(KB_DIR.glob("*.md"))),
        "kb_chars": len(KB_TEXT),
        "model": MINIMAX_MODEL,
        "key_configured": bool(MINIMAX_API_KEY),
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "7860")))
