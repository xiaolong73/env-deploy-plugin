#!/usr/bin/env python3
"""Save and inspect versioned vLLM Ascend docs, then render reviewed blocks offline."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = 'https://docs.vllm.ai/projects/ascend/zh-cn/'
MAX_HTML = 20 * 1024 * 1024
BRIDGE = Path(__file__).resolve().with_name('official_docs_bridge.mjs')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def workspace_path(value, *, parts_pattern):
    parts = value.split('/')
    if any(not re.fullmatch(parts_pattern, part) or part in {'.', '..'} or
           part.endswith(('.', ' ')) or re.fullmatch(r'(?i:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])', part.split('.')[0])
           for part in parts):
        raise ValueError(f'不是受支持的工作区相对路径：{value}')
    root = Path.cwd().resolve()
    target = root.joinpath(*parts)
    if target.resolve() != target:
        raise ValueError(f'不使用重定向到其他位置的路径：{value}')
    return target


def snapshot_path(value):
    return workspace_path(value, parts_pattern=r'[A-Za-z0-9_.-]+')


def index_url(version):
    if not re.fullmatch(r'v[0-9]{1,2}\.[0-9]{1,3}\.[0-9]{1,3}(?:rc[0-9]{1,2})?', version):
        raise ValueError('需要明确的官方文档版本，例如 v0.30.0。')
    return f'{ROOT}{version}/tutorials/models/index.html'


def tutorial_url(raw, version):
    url = urlsplit(raw)
    clean = urlunsplit(url._replace(fragment=''))
    prefix = index_url(version).removesuffix('index.html')
    if not clean.startswith(prefix) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*\.html', clean[len(prefix):]) or clean == index_url(version):
        raise ValueError('URL 必须是所选版本的 vLLM Ascend 中文官网模型页（不带查询参数）。')
    return clean


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def checked_html(data):
    if not data or len(data) > MAX_HTML:
        raise ValueError('HTML 为空或超出 20 MiB 限制。')
    return data.decode('utf-8-sig')


def read_html(path):
    with path.open('rb') as stream:
        data = stream.read(MAX_HTML + 1)
    checked_html(data)
    return data


def download(url):
    request = Request(url, headers={'Accept': 'text/html', 'User-Agent': 'vllm-ascend-deployment-docs/1'})
    with build_opener(NoRedirect()).open(request, timeout=30) as response:
        if response.status != 200 or response.headers.get_content_type() != 'text/html':
            raise ValueError('官网未返回 HTTP 200 HTML。')
        data = response.read(MAX_HTML + 1)
        size = response.headers.get('Content-Length')
        if size is not None and int(size) != len(data):
            raise ValueError('HTML 下载长度与官网响应不一致。')
    checked_html(data)
    return data


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def call_parser(directory, **payload):
    # Use a workspace file instead of child-process stdio pipes under the DSH Windows sandbox.
    directory.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=directory, prefix='.parser-', delete=False) as input_file:
        request = Path(input_file.name)
        input_file.write(json_bytes(payload))
    try:
        with tempfile.TemporaryFile(dir=directory) as output, tempfile.TemporaryFile(dir=directory) as error:
            status = subprocess.run(['node', str(BRIDGE), str(request)], stdin=subprocess.DEVNULL,
                                    stdout=output, stderr=error, timeout=45, check=False)
            if status.returncode:
                error.seek(0)
                raise ValueError(error.read(4000).decode('utf-8', errors='replace').strip() or '官网解析失败。')
            output.seek(0)
            return json.load(output)
    finally:
        request.unlink(missing_ok=True)


def load_snapshot(directory):
    manifest = read_json(directory / 'snapshot.json')
    if manifest['schema'] != 1 or tutorial_url(manifest['url'], manifest['version']) != manifest['url']:
        raise ValueError('快照记录格式或来源不正确。')
    data = read_html(directory / 'tutorial.html')
    if sha256(data) != manifest['htmlSha256']:
        raise ValueError('快照 HTML 的 SHA-256 不匹配；请使用原快照或新建快照。')
    return manifest, data


def resolve_model(args, directory):
    url = index_url(args.version)
    cache = snapshot_path(args.index_cache) / f'{args.version}.html'
    if cache.is_file() and not args.refresh_index:
        data = read_html(cache)
    else:
        data = download(url)
        atomic_write(cache, data)
    result = call_parser(directory, action='resolve', model=args.model, version=args.version, html=checked_html(data))
    return result


def inspect(args, directory):
    # An existing snapshot is immutable for this flow; selecting another section is offline.
    record = directory / 'snapshot.json'
    page = directory / 'tutorial.html'
    requested_url = tutorial_url(args.url, args.version) if args.url else None
    if args.html and not requested_url:
        raise ValueError('复用本地 HTML 时需要同时提供已确认的官网 --url。')
    if record.exists():
        manifest, data = load_snapshot(directory)
        if args.html or args.refresh_index or manifest['model'] != args.model or manifest['version'] != args.version or (requested_url and manifest['url'] != requested_url):
            raise ValueError('快照已存在，且来源或参数有变更；请指定新的 --snapshot 目录。')
        url = manifest['url']
        source = 'reused'
    else:
        if page.exists():
            raise ValueError('该目录已有 HTML 而缺少有效快照记录；请使用新目录（核对后可把该 HTML 作为 --html 输入）。')
        url = requested_url
        if not url:
            resolved = resolve_model(args, directory)
            if resolved['status'] != 'resolved':
                return resolved
            url = tutorial_url(resolved['url'], args.version)
        data = read_html(Path(args.html)) if args.html else download(url)
        # Persist the entire official response before the parser sees any model-page content.
        atomic_write(page, data)
        source = 'local-html' if args.html else 'downloaded'
        manifest = {'schema': 1, 'model': args.model, 'version': args.version, 'url': url, 'htmlSha256': sha256(data)}
    guide = call_parser(directory, action='inspect', model=args.model, version=args.version, url=url,
                        html=checked_html(data), section=args.section, topology=args.topology)
    if not record.exists():
        atomic_write(record, json_bytes(manifest))
    atomic_write(directory / 'guide.json', json_bytes(guide))
    summary = {key: value for key, value in guide.items() if key not in {'sections', 'setup'}}
    for key in ('sections', 'setup'):
        if key in guide:
            summary[key] = [{'title': group['title'], 'url': group['url'], 'blocks': [
                {k: block[k] for k in ('id', 'language')} for block in group['blocks'] if block['kind'] == 'code'
            ]} for group in guide[key]]
    if guide['status'] == 'selected':
        summary['snapshotRef'] = {'directory': args.snapshot, 'htmlSha256': manifest['htmlSha256']}
    return {**summary, 'snapshot': args.snapshot, 'source': source, 'htmlSha256': manifest['htmlSha256']}


def show_block(args, directory):
    manifest, data = load_snapshot(directory)
    return call_parser(directory, action='block', model=manifest['model'], version=manifest['version'],
                       url=manifest['url'], html=checked_html(data), section=args.section, blockId=args.block_id,
                       offset=args.offset, limit=args.limit)


def render(args, directory):
    manifest, data = load_snapshot(directory)
    spec = read_json(Path(args.spec))
    report = call_parser(directory, action='render', model=manifest['model'], version=manifest['version'],
                         url=manifest['url'], html=checked_html(data), section=args.section, files=spec['files'])
    outputs = []
    seen = set()
    for item in report['files']:
        path = workspace_path(item['path'], parts_pattern=r'[^\\:\x00-\x1f<>|?*\"]+')
        key = os.path.normcase(path)
        if key in seen or path.exists() or path.is_relative_to(directory) or path in directory.parents:
            raise ValueError(f'输出路径冲突、已存在或位于快照目录：{item["path"]}')
        seen.add(key)
        outputs.append((path, item['body'].encode('utf-8')))
    if any(parent in {path for path, _ in outputs} for path, _ in outputs for parent in path.parents):
        raise ValueError('不能同时把某个路径用作文件和目录。')
    for path, data in outputs:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as stream:
            stream.write(data)
    atomic_write(directory / 'render.json', json_bytes({**manifest, **report}))
    return {'status': 'rendered', 'report': f'{args.snapshot}/render.json', 'selected': report['selected'],
            'files': [{key: value for key, value in item.items() if key != 'body'} for item in report['files']]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    for action in ('resolve', 'snapshot'):
        command = commands.add_parser(action)
        command.add_argument('--model', required=True)
        command.add_argument('--version', required=True)
        command.add_argument('--snapshot', required=True, help='Workspace-relative metadata directory')
        command.add_argument('--index-cache', default='.ascend-docs/index')
        command.add_argument('--refresh-index', action='store_true')
        if action == 'snapshot':
            command.add_argument('--url')
            command.add_argument('--html', help='Reuse a supplied complete HTML file')
            command.add_argument('--section')
            command.add_argument('--topology')
    command = commands.add_parser('block')
    command.add_argument('--snapshot', required=True)
    command.add_argument('--section', required=True)
    command.add_argument('--block-id', required=True)
    command.add_argument('--offset', type=int, default=0, help='Character offset, starting from zero')
    command.add_argument('--limit', type=int, default=6000, help='Maximum characters to read (6000)')
    command = commands.add_parser('render')
    command.add_argument('--snapshot', required=True)
    command.add_argument('--section', required=True)
    command.add_argument('--spec', required=True, help='JSON file with files [{path, blockId, replacements?}]')
    args = parser.parse_args()
    try:
        directory = snapshot_path(args.snapshot)
        if args.action in {'resolve', 'snapshot'} and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}', args.model):
            raise ValueError('请提供有效的完整模型 ID。')
        if args.action == 'resolve':
            result = resolve_model(args, directory)
        elif args.action == 'snapshot':
            result = inspect(args, directory)
        elif args.action == 'block':
            if args.offset < 0 or not 1 <= args.limit <= 6000:
                raise ValueError('offset 必须非负，limit 必须在 1–6000 之间。')
            result = show_block(args, directory)
        else:
            result = render(args, directory)
        print(json.dumps(result, ensure_ascii=True))
        return 2 if result['status'] in {'not-found', 'section-not-found'} else 0
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print(f'错误：{exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
