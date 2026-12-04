"""正式環境啟動程式：以 Waitress 執行 LocalMD（由 IIS 反向代理到這個連接埠）。

    .venv\\Scripts\\python.exe serve.py [--port 5080] [--host 127.0.0.1] [--data D:\\LocalMD-data]
                                        [--prefix /localmd] [--https]

    --prefix   站台掛在虛擬目錄下時的路徑，例如 https://www.example.com/localmd 就用 --prefix /localmd
    --https    站台只走 HTTPS 時加上，登入 Cookie 會標記為 Secure

也可用環境變數 LOCALMD_PORT / LOCALMD_HOST / LOCALMD_DATA / LOCALMD_PREFIX / LOCALMD_HTTPS=1 設定。
資料目錄（預設為程式旁的 data 資料夾）內含資料庫 localmd.db 與 uploads 圖片資料夾。
"""
import argparse
import os

parser = argparse.ArgumentParser(description='LocalMD server')
parser.add_argument('--host', default=os.environ.get('LOCALMD_HOST', '127.0.0.1'))
parser.add_argument('--port', type=int, default=int(os.environ.get('LOCALMD_PORT', '5080')))
parser.add_argument('--data', default=None, help='data directory (database + uploads)')
parser.add_argument('--prefix', default=os.environ.get('LOCALMD_PREFIX', ''),
                    help='URL path the site is mounted under, e.g. /localmd')
parser.add_argument('--https', action='store_true', help='mark the session cookie Secure (HTTPS-only site)')
args = parser.parse_args()

prefix = '/' + args.prefix.strip('/') if args.prefix.strip('/') else ''
# these must be set before app is imported
os.environ['LOCALMD_PREFIX'] = prefix
if args.data:
    os.environ['LOCALMD_DATA'] = args.data
if args.https:
    os.environ['LOCALMD_HTTPS'] = '1'

from waitress import serve  # noqa: E402

from app import app  # noqa: E402

if __name__ == '__main__':
    print(f'LocalMD listening on http://{args.host}:{args.port}{prefix}/', flush=True)
    serve(app, host=args.host, port=args.port, threads=12, max_request_body_size=300 * 1024 * 1024,
          url_prefix=prefix)
