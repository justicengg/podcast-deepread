"""Create a clean, allowlisted desktop plugin package and local marketplace."""
import argparse
import json
import shutil
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent.parent
READER_FILES = ('index.html', 'app.js', 'style.css', 'store.js', 'icons.js', 'server.py', 'build.py', 'demo-data.js', 'LICENSE')
SKILL_FILES = ('SKILL.md', 'scripts/podcast.py', 'scripts/reader.py', 'references/import-workflow.md')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    output = args.output.expanduser().resolve()
    package = output / 'plugins' / 'podcast-deepread'
    files = {'.codex-plugin/plugin.json': ROOT / '.codex-plugin/plugin.json', 'LICENSE': ROOT / 'LICENSE', 'assets/plugin-icon.svg': ROOT / 'assets/plugin-icon.svg'}
    files.update({f'assets/reader/{name}': ROOT / name for name in READER_FILES})
    files.update({f'skills/podcast-deep-reader/{name}': ROOT / 'skills/podcast-deep-reader' / name for name in SKILL_FILES})
    if package.exists() and any(path.is_file() and path.relative_to(package).as_posix() not in files for path in package.rglob('*')):
        raise SystemExit('Unexpected files in package directory; use a clean output directory.')
    for relative, source in files.items():
        destination = package / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
    manifest = json.loads(files['.codex-plugin/plugin.json'].read_text())
    archive = output / f"podcast-deepread-{manifest['version']}.zip"
    with ZipFile(archive, 'w', ZIP_DEFLATED) as zip_file:
        for relative in sorted(files):
            zip_file.write(package / relative, relative)
    catalog = output / '.agents/plugins/marketplace.json'
    catalog.parent.mkdir(parents=True, exist_ok=True)
    catalog.write_text(json.dumps({'name': 'deepread-local', 'interface': {'displayName': 'Podcast DeepRead Local'}, 'plugins': [{'name': 'podcast-deepread', 'source': {'source': 'local', 'path': './plugins/podcast-deepread'}, 'policy': {'installation': 'AVAILABLE', 'authentication': 'ON_INSTALL'}, 'category': 'Productivity'}]}, indent=2) + '\n')
    print(archive)


if __name__ == '__main__':
    main()
