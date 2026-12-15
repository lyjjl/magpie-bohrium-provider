import { createServer } from 'node:http';

export async function startMagpieFixture() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer fixture-key') {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: 'fixture key required', type: 'authentication_error', code: 'invalid_api_key' } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/__proof_requests') {
      res.end(JSON.stringify({ requests: requests.filter(request => request.path !== '/__proof_requests') }));
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({ object: 'list', data: [
        {
          id: 'fixture-responses', object: 'model', display_name: 'Fixture Responses', protocols: ['responses'],
          context_length: 4096, max_input_tokens: 4096, max_tokens: 1024, lifecycle: 'active',
          supports_reasoning: false, supports_image_in: false,
          gateway: {
            schema_version: 1, capabilities: { tool_call: true },
            limits: { context_window_tokens: 4096, max_output_tokens: 1024 },
            modalities: { input: ['text'], output: ['text'] }, reasoning: { supported: false },
          },
        },
        {
          id: 'fixture-chat', object: 'model', display_name: 'Fixture Chat', protocols: ['chat'],
          context_length: 4096, max_input_tokens: 4096, max_tokens: 1024, lifecycle: 'active',
          supports_reasoning: false, supports_image_in: false,
          gateway: {
            schema_version: 1, capabilities: { tool_call: true },
            limits: { context_window_tokens: 4096, max_output_tokens: 1024 },
            modalities: { input: ['text'], output: ['text'] }, reasoning: { supported: false },
          },
        },
      ] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/responses') {
      const message = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'fixture response', annotations: [], logprobs: [] }] };
      const response = { id: 'resp_fixture', object: 'response', created_at: 1797292800, model: body.model, status: 'completed', output: [message], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
      if (!body.stream) {
        res.end(JSON.stringify(response));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      const event = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
      const events = [
        event('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null }, sequence_number: 0 }),
        event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] }, sequence_number: 1 }),
        event('response.content_part.added', { output_index: 0, item_id: message.id, content_index: 0, part: { type: 'output_text', text: '', annotations: [] }, sequence_number: 2 }),
        event('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: 'fixture ', sequence_number: 3 }),
        event('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: 'response', sequence_number: 4 }),
        event('response.output_text.done', { output_index: 0, item_id: message.id, content_index: 0, text: 'fixture response', sequence_number: 5 }),
        event('response.content_part.done', { output_index: 0, item_id: message.id, content_index: 0, part: message.content[0], sequence_number: 6 }),
        event('response.output_item.done', { output_index: 0, item: message, sequence_number: 7 }),
        event('response.completed', { response, sequence_number: 8 }),
      ];
      for (const chunk of events) res.write(chunk);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1797292800, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture chat' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1797292800, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\ndata: [DONE]\n\n`);
        res.end();
      } else {
        res.end(JSON.stringify({ id: 'chatcmpl_fixture', object: 'chat.completion', created: 1797292800, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'fixture chat' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
      }
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: { message: 'fixture route not found' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }),
  };
}
