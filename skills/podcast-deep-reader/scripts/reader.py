"""Configure, initialize, import and launch a persistent local reader."""
import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.request import build_opener, ProxyHandler
from urllib.error import URLError

PLUGIN = Path(__file__).resolve().parents[3]
DEFAULT_HOME = Path.home() / 'Documents' / 'Podcast DeepRead'
READER_FILES = ('index.html', 'app.js', 'style.css', 'store.js', 'icons.js', 'server.py', 'build.py', 'demo-data.js', 'LICENSE')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--home', type=Path, default=DEFAULT_HOME)
    commands = parser.add_subparsers(dest='command', required=True)
    configure = commands.add_parser('configure')
    configure.add_argument('--reader', type=Path)
    configure.add_argument('--library', type=Path)
    configure.add_argument('--data-dir', type=Path)
    configure.add_argument('--port', type=int)
    configure.add_argument('--asr-python', type=Path)
    configure.add_argument('--asr-model', type=Path)
    configure.add_argument('--backend', choices=('mlx', 'faster'))
    commands.add_parser('status')
    commands.add_parser('import')
    commands.add_parser('start')
    args = parser.parse_args()
    home = args.home.expanduser().resolve()
    config_path = home / 'plugin-config.json'
    config = {'reader': str(home / 'reader'), 'library': str(home / 'library'), 'data_dir': str(home / 'user_data'), 'port': 18768}
    if config_path.exists():
        config.update(json.loads(config_path.read_text()))
    if args.command == 'configure':
        for field in ('reader', 'library', 'data_dir', 'port', 'asr_python', 'asr_model', 'backend'):
            value = getattr(args, field)
            if value is not None:
                config[field] = str(value.expanduser().absolute()) if isinstance(value, Path) else value
        if not 1024 <= config['port'] <= 65535:
            parser.error('Port must be between 1024 and 65535')
        home.mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps(config, indent=2) + '\n')
    reader = Path(config['reader'])
    library = Path(config['library'])
    data_dir = Path(config['data_dir'])
    url = f"http://127.0.0.1:{config['port']}/"
    if args.command in ('status', 'configure'):
        print(json.dumps({**config, 'url': url, 'reader_exists': (reader / 'server.py').is_file()}, indent=2))
        return
    if reader == home / 'reader':
        source = PLUGIN / 'assets/reader'
        if not source.is_dir():
            source = PLUGIN
        reader.mkdir(parents=True, exist_ok=True)
        for name in READER_FILES:
            shutil.copy2(source / name, reader / name)
    elif not (reader / 'server.py').is_file():
        parser.error('Configured reader checkout does not exist.')
    library.mkdir(parents=True, exist_ok=True)
    if args.command == 'import':
        subprocess.run([sys.executable, str(reader / 'build.py'), str(library)], check=True)
    else:
        try:
            with build_opener(ProxyHandler({})).open(url + 'api/health', timeout=2) as response:
                health = json.load(response)
            if Path(health.get('dbPath', '')).resolve() != (data_dir / 'deepread.db').resolve():
                parser.error('The port is occupied by another reader database; choose a different port.')
            print('Reader already running:', url)
            return
        except (URLError, TimeoutError):
            pass
        subprocess.run([sys.executable, str(reader / 'server.py'), '--port', str(config['port']), '--data-dir', str(data_dir), '--no-open'], check=True)


if __name__ == '__main__':
    main()
