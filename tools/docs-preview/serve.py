from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
PORT = 4200


class Handler(SimpleHTTPRequestHandler):
    def guess_type(self, path):
        base = super().guess_type(path)
        if base == 'text/html':
            return 'text/html; charset=utf-8'
        return base


os.chdir(os.path.join(ROOT, '.preview-tmp', 'site'))
print(f'Docs preview: http://127.0.0.1:{PORT}/')
ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
