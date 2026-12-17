import { createServer } from 'node:http';

const receivedPage = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>站点验证预览</title><main><h1>站点验证预览</h1><p>浏览器校验参数已接收</p><p>原站校验待回传</p><a href="/">重新打开验证页</a></main></html>';

export async function startSiteVerificationPreview({ html, bootstrap, bootstrapPath, port = 0 }) {
  let parameters;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || !['/', bootstrapPath].includes(url.pathname)) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = bootstrap;
    let contentType = 'text/javascript; charset=utf-8';
    if (url.pathname === '/') {
      const fields = [...url.searchParams].filter(([name]) => name === 'alichlgref' || /^(?:type|encode)__\d+$/u.test(name));
      if (fields.some(([name, value]) => /^(?:type|encode)__\d+$/u.test(name) && value)) {
        parameters = Object.fromEntries(fields);
        body = receivedPage;
      } else {
        body = html;
      }
      contentType = 'text/html; charset=utf-8';
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    get parameters() { return parameters; },
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
