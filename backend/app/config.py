from __future__ import annotations

import os
from pathlib import Path

APP_NAME = "ASH"
APP_FULL_NAME = "Auralis Self Hosted"
VERSION = "1.0.0"

USERS_DIR = Path(os.getenv("ASH_USERS_DIR", "/users")).resolve()
DATA_DIR = Path(os.getenv("ASH_DATA_DIR", "/data")).resolve()
FRONTEND_DIR = Path(
    os.getenv("ASH_FRONTEND_DIR", str(Path(__file__).resolve().parents[2] / "frontend"))
).resolve()
