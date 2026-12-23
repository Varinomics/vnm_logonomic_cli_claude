"""Validates the packaged Mods with the installed Claude Code and runs their native tests; no account calls."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--claude', default='claude', help='Claude Code command or path; the one on PATH by default.')
parser.add_argument('--assets', required=True, type=Path, help='The assets directory of the built package.')
options = parser.parse_args()

program = shutil.which(options.claude)
if not program:
    print(f'{options.claude} was not found: the packaged Mods were not checked by Claude Code.')
    sys.exit(77)

with tempfile.TemporaryDirectory(prefix='claude-mod-native-') as temporary:
    root = Path(temporary)
    environment = {key: value for key, value in os.environ.items() if not key.upper().startswith(
        ('CLAUDE', 'ANTHROPIC_', 'LOGONOMIC_', 'OTEL_'))}
    environment.update({'HOME': str(root), 'USERPROFILE': str(root), 'CLAUDE_CONFIG_DIR': str(root / 'profile'),
        'DISABLE_AUTOUPDATER': '1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1'})

    def claude(*arguments, **options):
        return subprocess.run([program, *arguments], cwd=root, env=environment, stdin=subprocess.DEVNULL, **options)

    version = claude('--version', stdout=subprocess.PIPE, text=True, check=True).stdout.strip()
    print(version, flush=True)
    failed = False
    for name in ('claude-hooks', 'claude-wake-dispatch'):
        shutil.copytree(options.assets / name, root / name)
        failed |= bool(claude('plugin', 'validate', str(root / name)).returncode)
    tests = Path(__file__).resolve().parent
    for path in (tests / 'claude_mod_session.ts', *tests.glob('*_mod.test.ts')):
        shutil.copy(path, root / 'claude-hooks')
    # Claude refuses a test file that scripts an event it does not have.
    if tuple(map(int, re.match(r'(\d+)\.(\d+)\.(\d+)', version).groups())) < (2, 1, 336):
        (root / 'claude-hooks/claude_chat_mod.test.ts').unlink()
        print('claude_chat_mod.test.ts was left out: the chat needs Claude Code 2.1.336.', flush=True)
    failed |= bool(claude('plugin', 'test', str(root / 'claude-hooks')).returncode)
sys.exit(failed)
