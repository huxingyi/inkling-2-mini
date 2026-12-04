#!/usr/bin/env python3
"""Benchmark image payload size and image token cost against the local llama-server.

For each requested payload size it:
  - resizes/compresses pi-playground/IMG_7669.jpg to roughly that many bytes
  - records image dimensions, payload bytes, and HTTP timings
  - sends the image to /v1/chat/completions with a generic "what is in this image?" prompt
  - reports prompt_n (total tokens), and image-only tokens = prompt_n(with image) - prompt_n(text only)
  - writes pi/agent/models.json inputLimits.images.resize.maxBytes to the tested size (restored on exit)

Results: bench/image-results.md and bench/image-<...>.json. Run via scripts/bench-image.sh (not shipped).

Env:
  SIZES   comma/space list of target payload sizes in bytes (default: 100000,250000,500000,800000,1200000,2000000)
  URL     default http://127.0.0.1:8080
  NO_RESTORE=1  keep the final models.json instead of restoring
"""
import argparse, base64, json, os, re, sys, time, urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "bench"; OUT.mkdir(exist_ok=True)
IMG = ROOT / "pi-playground" / "IMG_7669.jpg"
MODELS = ROOT / "pi" / "agent" / "models.json"
URL = os.environ.get("URL", "http://127.0.0.1:8080")
TEXT_ONLY = "Describe every detail in this image: objects, text and numbers, colors, layout and orientation. List each element."

def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with open(OUT / "image-progress.log", "a") as f: f.write(line + "\n")

def post(path, body, timeout=600):
    req = urllib.request.Request(URL + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=timeout))

def healthy():
    try: return json.load(urllib.request.urlopen(URL + "/health", timeout=3)).get("status") == "ok"
    except Exception: return False

def make_payload(img, target_bytes):
    """Return (b64_data_uri, width, height, actual_bytes) at ~target_bytes."""
    w, h = img.size
    # Start with a cap on dimensions so payload stays bounded.
    scale = 1.0
    best = None
    for quality in (85, 70, 60, 50, 40, 30):
        for _ in range(3):
            out = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
            save_path = OUT / "_tmp.jpg"
            out.save(save_path, "JPEG", quality=quality, optimize=True)
            size = save_path.stat().st_size
            if best is None or abs(size - target_bytes) < abs(best[3] - target_bytes):
                best = (save_path.read_bytes(), out.size[0], out.size[1], size)
            if size <= target_bytes:
                break
            scale *= 0.75
        if best and best[3] <= target_bytes: break
    b, cw, ch, size = best
    b64 = base64.b64encode(b).decode()
    return f"data:image/jpeg;base64,{b64}", cw, ch, size

def patch_models_json(max_bytes):
    orig = MODELS.read_text()
    data = json.loads(orig)
    try:
        limits = data["providers"]["inkling"]["models"][0]["inputLimits"]["images"]
        limits["resize"]["maxBytes"] = max_bytes
        limits["resize"].setdefault("maxWidth", 1024)
        limits["resize"].setdefault("maxHeight", 1024)
        MODELS.write_text(json.dumps(data, indent=2) + "\n")
        return orig
    except Exception:
        return orig

def extract(a):
    """Content or reasoning_content (the chat template may spend the whole budget
    on chain-of-thought, leaving content empty)."""
    m = a.get("choices", [{}])[0].get("message", {})
    return (m.get("content") or m.get("reasoning_content") or ""), m.get("reasoning_content") or ""

def post_image(uri, max_tokens=4096):
    return post("/v1/chat/completions", {
        "model": "inkling-2-mini", "max_tokens": max_tokens, "temperature": 0,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": TEXT_ONLY},
            {"type": "image_url", "image_url": {"url": uri}},
        ]}],
        "chat_template_kwargs": {"reasoning_effort": "none"},
    })

EXPECTED_KEYWORDS = ("receipt", "hand", "countertop", "eftpos", "$19.91")

def quality_of(answer):
    """Fraction of expected keywords present in the answer (0.0-1.0)."""
    if not answer: return 0.0, []
    low = answer.lower()
    matched = [k for k in EXPECTED_KEYWORDS if k in low]
    return len(matched) / len(EXPECTED_KEYWORDS), matched

def post_text():
    return post("/v1/chat/completions", {
        "model": "inkling-2-mini", "max_tokens": 64, "temperature": 0,
        "messages": [{"role": "user", "content": TEXT_ONLY}],
        "chat_template_kwargs": {"reasoning_effort": "none"},
    })

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--sizes", default=os.environ.get("SIZES", "100000,250000,500000,800000,1200000,2000000"))
    ap.add_argument("--no-restore", action="store_true")
    args = ap.parse_args()
    sizes = [int(x) for x in re.split(r"[,\s]+", args.sizes.strip()) if x]

    if not healthy():
        sys.exit("Server not up on " + URL + ". Run scripts/start-server.sh first.")
    if not IMG.exists():
        sys.exit("Image not found: " + str(IMG))

    orig_models = None
    try:
        orig_models = MODELS.read_text()
        with open(OUT / "image-progress.log", "a") as f: f.write(f"\n=== bench {time.strftime('%H:%M:%S')} ===\n")
        results = []
        # baseline text-only token count
        try: text_prompt_n = post_text()["timings"]["prompt_n"]
        except Exception as e: text_prompt_n = None; log(f"text-only baseline failed: {e}")

        for target in sizes:
            log(f"target payload {target} bytes")
            try:
                uri, w, h, size = make_payload(Image.open(IMG), target)
            except Exception as e:
                log(f"payload creation failed: {e}"); continue
            orig_models = patch_models_json(size)
            r = {"target": target, "bytes": size, "width": w, "height": h,
                 "model_max_bytes": size}
            t0 = time.time()
            try:
                a = post_image(uri)
                t = a.get("timings", {})
                ans, reasoning = extract(a)
                r.update({"prompt_n": t.get("prompt_n"), "gen_tps": round(t.get("predicted_per_second", 0), 1),
                          "prompt_tps": round(t.get("prompt_per_second", 0), 1),
                          "s": round(time.time() - t0, 1),
                          "finish_reason": a.get("choices", [{}])[0].get("finish_reason"),
                          "answer": ans, "reasoning": reasoning})
                q, matched = quality_of(r.get("answer"))
                r.update({"quality": round(q, 2), "matched": matched})
                if text_prompt_n is not None and r["prompt_n"] is not None:
                    r["image_tokens"] = r["prompt_n"] - text_prompt_n
            except Exception as e:
                r["error"] = str(e)[:200]
            results.append(r); log(f"{r.get('bytes')} B {r.get('width')}x{r.get('height')} -> prompt {r.get('prompt_n')} tok ({r.get('image_tokens')} img) {r.get('s')}s {r.get('error', '')}")
        (OUT / "image-results.json").write_text(json.dumps({"text_prompt_n": text_prompt_n, "results": results}, indent=2))
        write_report(results, text_prompt_n)
    finally:
        if orig_models is not None and not args.no_restore:
            MODELS.write_text(orig_models)
            log("restored pi/agent/models.json inputLimits")

def write_report(results, text_prompt_n):
    rows = ["# Image payload benchmark\n\n",
            "| target B | actual B | px | prompt tok | image tok | quality | prom tok/s | gen tok/s | s | error |",
            "|---|---|---|---|---|---|---|---|---|---|"]
    for r in results:
        rows.append(f"| {r['target']} | {r['bytes']} | {r.get('width')}x{r.get('height')} | {r.get('prompt_n')} | {r.get('image_tokens')} | {r.get('quality')} ({','.join(r.get('matched') or [])}) | {r.get('prompt_tps')} | {r.get('gen_tps')} | {r.get('s')} | {r.get('error')} |")
    rows.append(f"\ntext-only baseline prompt_n: {text_prompt_n}\n")
    rows.append("\nDetails: bench/image-results.json")
    (OUT / "image-results.md").write_text("\n".join(rows) + "\n")

if __name__ == "__main__":
    main()
