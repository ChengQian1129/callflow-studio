"""Inspect the public build boundary; package only the enumerated public files.

This checks build topology and server delivery configuration. It cannot certify
semantic release rights; approved public content still needs source review.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil


def audit(root):
    root = root.resolve(strict=True)
    index = (root / 'index.html').read_text(encoding='utf-8')
    public_files = [root / 'index.html', *([root / 'spec_viewer.html'] if (root / 'spec_viewer.html').is_file() else [])]
    for directory in ('assets', 'fonts'):
        if (root / directory).exists():
            public_files.extend(path for path in (root / directory).rglob('*') if path.is_file())
    # Generic formatter regexes are shared reader code, not source payloads.
    # Scan concrete source identities, source-only copy and operation literals.
    forbidden = re.compile(
        r'Ericsson predefined case:|TestCase\.[a-f0-9-]{16,}|Ericsson node commands|'
        r'Appointed Command|Point Command|'
        r'(?<![A-Za-z0-9])(?:ITC|UETRACE|V[\s_-]?TAP|CCRC|EBM)(?![A-Za-z0-9])|'
        r'probe[\s_-]+event[\s_-]+report[\s_-]+broker', re.IGNORECASE)
    errors = []
    for path in public_files:
        if path.suffix in ('.js', '.json', '.html', '.map'):
            content = path.read_text(encoding='utf-8')
            if forbidden.search(content):
                errors.append('Protected source marker in public asset: ' + path.relative_to(root).as_posix())
            # All static imports in public modules must remain public. Dynamic
            # source-workbench import happens only after server grant checks.
            if path.suffix == '.js':
                imports = re.findall(r'(?:from\s*|import\s*)[\'\"]([^\'\"]+)[\'\"]', content)
                if any('protected/' in value for value in imports):
                    errors.append('Public static dependency imports protected chunk: ' + path.name)
    if re.search(r'<link[^>]+(?:modulepreload|stylesheet)[^>]+/protected/', index):
        errors.append('Public HTML preloads protected code')
    for directory in ('lab-data', 'outputs', 'runtime_data', 'demo-data'):
        if (root / directory).exists():
            errors.append('Source directory copied into distributable build: ' + directory)
    records = [{'file': path.relative_to(root).as_posix(),
                'sha256': hashlib.sha256(path.read_bytes()).hexdigest()} for path in public_files]
    return {'publicFiles': records, 'protectedDirectory': 'protected/',
            'deliveryRequirement': 'Serve enumerated ordinary assets and the standard spec viewer publicly. Route protected/ and source-bound APIs/files through resource authorization; never publish the whole dist directory as public static files.',
            'errors': errors}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=Path(__file__).resolve().parents[1] / 'dist')
    parser.add_argument('--out', type=Path)
    parser.add_argument('--public-out', type=Path, help='Create a NEW directory containing only audited public files')
    args = parser.parse_args()
    result = audit(args.dist)
    if args.public_out and not result['errors']:
        # Refuse an existing destination: never retain stale protected assets
        # from an earlier mixed deployment or remove someone else's files.
        target = args.public_out.resolve()
        if target.exists():
            parser.error('--public-out must be a new directory')
        source = args.dist.resolve(strict=True)
        if target == source or source in target.parents:
            parser.error('--public-out must be outside dist')
        target.mkdir(parents=True)
        for record in result['publicFiles']:
            destination = target / record['file']
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / record['file'], destination)
        result['publicOutput'] = str(target)
    if args.out:
        args.out.write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps({'publicFileCount': len(result['publicFiles']), 'errors': result['errors']}))
    raise SystemExit(1 if result['errors'] else 0)


if __name__ == '__main__':
    main()
