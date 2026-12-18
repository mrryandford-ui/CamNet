"""Run the existing Nexus handler on loopback for the Solo emulator test.

Set CAMNET_NEXUS_ROOT, CAMNET_PHASE2_EVIDENCE, CAMNET_PHASE2_MODE (stub or real)
and CAMNET_EVENT_TOKEN in the process environment. Use disposable credentials.
The stub supports the Android harness's lost-ack and timeout scenarios.
"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path
from aiohttp import web

ROOT = Path(os.environ["CAMNET_NEXUS_ROOT"])
EVIDENCE = Path(os.environ["CAMNET_PHASE2_EVIDENCE"])
SCENARIO = EVIDENCE / "stub-scenario.txt"
sys.path.insert(0, str(ROOT))
from zeropoint.camnet_events import build_camnet_events_handler
from zeropoint.control_plane.ai_orchestrator import AIOrchestrator


class TestOrchestrator:
    def __init__(self, real):
        self.real = real
        self.inner = AIOrchestrator() if real else None

    async def submit(self, task_type, payload, **kwargs):
        if task_type == "triage_alert":
            return {"triage_priority": 3, "recommended_actions": []}
        start = time.monotonic()
        if self.real:
            result = await self.inner.submit(task_type, payload, **kwargs)
        else:
            if SCENARIO.exists() and SCENARIO.read_text().strip() == "timeout":
                await asyncio.sleep(2)
            result = {"status": "ok", "analysis": "STUB: Synthetic alternating test frame.",
                      "model": "test-stub", "backend": "test-stub"}
        print(f"{'MEASURED' if self.real else 'STUB'} inference_seconds={time.monotonic()-start:.3f} status={result.get('status')}", flush=True)
        return result


async def main():
    mode = os.environ["CAMNET_PHASE2_MODE"]
    if mode not in {"stub", "real"}:
        raise ValueError("Mode must be stub or real")
    handler = build_camnet_events_handler({"camnet_events": {
        "enabled": True, "token_env": "CAMNET_EVENT_TOKEN",
        "snapshot_dir": str(EVIDENCE / (mode + "-snapshots")),
        "inference_timeout_sec": 60 if mode == "real" else 1,
        "vision_model": "moondream", "ollama_url": "http://127.0.0.1:11434"}})
    handler.set_orchestrator(TestOrchestrator(mode == "real"))
    app = web.Application()
    lost = set()

    async def route(request):
        selected = SCENARIO.read_text().strip() if mode == "stub" and SCENARIO.exists() else ""
        response = await handler.handle(request)
        body = json.loads(response.text)
        print(f"{mode.upper()} HTTP={response.status} status={body.get('status')}", flush=True)
        if selected == "lost-ack" and response.status == 200 and body.get("status") == "ok":
            event_id = body.get("event_id")
            if event_id not in lost:
                lost.add(event_id)
                request.transport.close()
        return response

    app.router.add_post("/api/camnet/v1/events", route)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 18765).start()
    print("READY " + mode, flush=True)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
