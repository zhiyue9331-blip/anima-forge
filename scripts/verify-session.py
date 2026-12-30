"""uv run --with google-colab-cli python -B scripts/verify-session.py"""
import sys
from pathlib import Path
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock, patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin-bundle/workers"))
import colab_bridge as b

with patch.object(b, "_get_token_from_keyring", return_value="{}"), \
     patch.object(b, "_save_token_to_keyring") as save, \
     patch.object(b.Credentials, "from_authorized_user_info") as load:
    c = load.return_value
    c.valid, c.expired, c.refresh_token = True, False, "test"
    c.expiry = datetime.now(timezone.utc) + timedelta(minutes=40)
    assert b._load_non_interactive_credentials() is c
    c.refresh.assert_not_called()
    for minutes in [8, -1]:
        c.expiry = datetime.now(timezone.utc) + timedelta(minutes=minutes)
        c.valid, c.expired = minutes > 0, minutes < 0
        assert b._load_non_interactive_credentials() is c
    assert save.call_count == c.refresh.call_count == 2
    c.refresh.side_effect = TimeoutError()
    with patch.object(b, "emit_json") as emit:
        b.cmd_session(None)
        emit.assert_called_once_with({"ok": False, "reason": "credential_check_failed"})
    c.refresh.side_effect = b.RefreshError("invalid_grant")
    assert b._load_non_interactive_credentials() is None
    assert save.call_count == 2
print("Session tests passed")
