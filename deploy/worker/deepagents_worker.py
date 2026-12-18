"""Isolated worker entry point. The controller supplies a run-scoped broker URL.
No upstream credentials, repository write token, or shell tool is required.
The agent proposes small edits to files it has read (exact old text -> new text) and complete text only
for approved new files. The controller applies the edits to the pinned commit's real files, validates
the result and writes it; the worker never returns a whole existing file.
"""
import json
import os
import re
import sys
from urllib.parse import urlsplit

MAX = 65536
# The result (edits and new files) must fit the sandbox wrapper's 64 KiB limit, with room for the envelope.
RESULT_BUDGET = 60000
MAX_EDITS = 200
MAX_EDIT_SIDE = 16384
MAX_NEW_FILE = 65536
# A reply must be able to hold an edit or a complete new file. The controller passes the operator's limit
# (SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS, the same number the broker grants), so the two cannot disagree.
MAX_OUTPUT_TOKENS = 8192
MAX_OUTPUT_FLOOR, MAX_OUTPUT_CEILING = 1024, 131072
# A source file the agent may read (the controller applies edits to files up to 256 KiB), and how much of the approved
# scope is put in front of the model before its first call: 768 KiB is about 200K tokens, cents at the cached rate.
MAX_SOURCE = 262144
PRELOAD_BUDGET = 786432
# A model call may write a long reply (the broker waits up to 295 s); a run reads many files and makes many
# edits, each a model step and a tool step. The broker's call count, not this, is the real bound.
MODEL_TIM¶»§q«^