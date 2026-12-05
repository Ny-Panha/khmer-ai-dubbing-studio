const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const test = require('node:test');

const jobRoutes = require('../routes/jobRoutes');
const { productionJobQueue } = require('../services/pipeline/productionJobQueue');

class MockResponse extends EventEmitter {
  constructor() {
    super();
    this.headers = {};
    this.writableEnded = false;
    this.destroyed = false;
    this.body = '';
  }

  setHeader(name, value) {
    this.headers[name] = value;
  }

  flushHeaders() {}

  write(chunk) {
    this.body += chunk;
    return true;
  }

  end() {
    this.writableEnded = true;
  }
}

function openStreamHandler() {
  const routeLayer = jobRoutes.stack.find((layer) => layer.route?.path === '/stream');
  assert.ok(routeLayer, 'jobs router must expose the SSE stream route');
  const req = new EventEmitter();
  req.query = {};
  req.socket = { setKeepAlive() {} };
  const res = new MockResponse();
  routeLayer.route.stack[0].handle(req, res);
  return { req, res };
}

test('SSE stream remains active after request close and cleans up on response close', () => {
  const events = productionJobQueue.events;
  const initialListeners = events.listenerCount('job_change');
  const { req, res } = openStreamHandler();

  try {
    assert.match(res.body, /event: init/);
    assert.equal(events.listenerCount('job_change'), initialListeners + 1);

    req.emit('close');
    assert.equal(events.listenerCount('job_change'), initialListeners + 1);

    jobRoutes.closeAllJobStreams();
    assert.equal(res.writableEnded, true);
    assert.equal(events.listenerCount('job_change'), initialListeners);

    const disconnectedStream = openStreamHandler();
    assert.equal(events.listenerCount('job_change'), initialListeners + 1);
    disconnectedStream.res.emit('close');
    assert.equal(events.listenerCount('job_change'), initialListeners);
  } finally {
    jobRoutes.closeAllJobStreams();
  }
});
