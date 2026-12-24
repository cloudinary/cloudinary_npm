const https = require('https');
const util = require('util');
const { EventEmitter } = require('events');
const sinon = require('sinon');
const cloudinary = require('../../lib/cloudinary');
const createTestConfig = require('../testUtils/createTestConfig');

const API_KEY = 'test-api-key';
const API_SECRET = 'test-api-secret';
const OAUTH_TOKEN = 'test-oauth-token';
const BASIC_AUTH = Buffer.from(`${API_KEY}:${API_SECRET}`).toString('base64');

const ERROR_PATHS = {
  'an API error': (res) => {
    res.statusCode = 404;
    return () => {
      res.emit('data', JSON.stringify({ error: { message: 'Resource not found' } }));
      res.emit('end');
    };
  },
  'a response stream error': (res) => {
    res.statusCode = 200;
    return () => res.emit('error', new Error('aborted'));
  },
  'an unexpected status code': (res) => {
    res.statusCode = 502;
    return () => {};
  }
};

const CREDENTIALS = {
  'an API key and secret': () => ({ api_key: API_KEY, api_secret: API_SECRET }),
  'an OAuth token': () => ({ oauth_token: OAUTH_TOKEN }),
  // The sockets of a real agent hold the raw headers of the request
  'a custom agent': () => ({
    api_key: API_KEY,
    api_secret: API_SECRET,
    agent: { sockets: [`Authorization: Basic ${BASIC_AUTH}`] }
  })
};

function expectNoCredentials(error) {
  const output = util.inspect(error, { depth: null, showHidden: true });
  [API_KEY, API_SECRET, OAUTH_TOKEN, BASIC_AUTH].forEach((value) => {
    expect(output).not.to.contain(value);
  });
}

describe('credentials in Admin API errors', function () {
  let requestStub;

  function mockResponse(prepare) {
    requestStub = sinon.stub(https, 'request').callsFake((options, callback) => {
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.write = () => {};
      request.end = () => setImmediate(() => {
        const res = new EventEmitter();
        res.headers = {};
        const respond = prepare(res);
        callback(res);
        respond();
      });
      return request;
    });
  }

  beforeEach(function () {
    cloudinary.config(createTestConfig());
  });

  afterEach(function () {
    requestStub.restore();
  });

  Object.keys(ERROR_PATHS).forEach((path) => {
    Object.keys(CREDENTIALS).forEach((type) => {
      it(`should not expose ${type} on ${path}`, async function () {
        mockResponse(ERROR_PATHS[path]);
        const callback = sinon.spy();
        let error;

        try {
          await cloudinary.v2.api.resource('sample', CREDENTIALS[type](), callback);
        } catch (e) {
          error = e;
        }

        expect(error.request_options.method).to.be('GET');
        expectNoCredentials(error);
        sinon.assert.calledOnce(callback);
        expectNoCredentials(callback.firstCall.args[0]);
      });
    });
  });

  it('should still send the credentials with the request', async function () {
    mockResponse(ERROR_PATHS['an API error']);
    await cloudinary.v2.api.resource('sample', CREDENTIALS['an API key and secret']()).catch(() => {});
    await cloudinary.v2.api.resource('sample', CREDENTIALS['an OAuth token']()).catch(() => {});

    expect(requestStub.firstCall.args[0].auth).to.be(`${API_KEY}:${API_SECRET}`);
    expect(requestStub.secondCall.args[0].headers.Authorization).to.be(`Bearer ${OAUTH_TOKEN}`);
  });
});
