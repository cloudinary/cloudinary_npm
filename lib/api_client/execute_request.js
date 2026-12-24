// eslint-disable-next-line import/order
const config = require("../config");
const https = /^http:/.test(config().upload_prefix) ? require('http') : require('https');
const querystring = require("querystring");
const utils = require("../utils");
const ensureOption = require('../utils/ensureOption').defaults(config());
const { URL } = require('url');

const { extend, includes, isEmpty } = utils;

const agent = config.api_proxy ? new https.Agent(config.api_proxy) : null;

function encodeFieldPart(boundary, name, value) {
  return [
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="${name}"\r\n`,
    '\r\n',
    `${value}\r\n`,
    ''
  ].join('');
}

function encodeFilePart(boundary, type, name, filename) {
  return [
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\n`,
    `Content-Type: ${type}\r\n`,
    '\r\n',
    ''
  ].join('');
}

function buildMultipartBody(params, boundary) {
  const parts = [];
  utils.hashToParameters(params).forEach(([key, value]) => {
    if (value == null) {
      return;
    }
    if (typeof value === 'object' && Buffer.isBuffer(value.data)) {
      parts.push(Buffer.from(encodeFilePart(boundary, 'application/octet-stream', key, value.filename), 'binary'));
      parts.push(value.data);
      parts.push(Buffer.from('\r\n', 'ascii'));
    } else {
      parts.push(Buffer.from(encodeFieldPart(boundary, key, value), 'utf8'));
    }
  });
  parts.push(Buffer.from(`--${boundary}--`, 'ascii'));
  return Buffer.concat(parts);
}

function execute_request(method, params, auth, api_url, callback, options = {}) {
  method = method.toUpperCase();
  const deferred = utils.deferredPromise();

  let query_params, handle_response; // declare to user later
  let key = auth.key;
  let secret = auth.secret;
  let oauth_token = auth.oauth_token;
  let content_type = 'application/x-www-form-urlencoded';

  if (options.content_type === 'json') {
    query_params = JSON.stringify(params);
    content_type = 'application/json';
  } else if (options.content_type === 'multipart') {
    const boundary = utils.random_public_id();
    query_params = buildMultipartBody(params, boundary);
    content_type = `multipart/form-data; boundary=${boundary}`;
  } else {
    query_params = querystring.stringify(params);
  }

  if (method === "GET") {
    api_url += "?" + query_params;
  }

  const parsedUrl = new URL(api_url);
  let request_options = {
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    path: parsedUrl.pathname + parsedUrl.search,
    pathname: parsedUrl.pathname,
    query: parsedUrl.search ? parsedUrl.search.substring(1) : ''
  };

  if (parsedUrl.port) {
    request_options.port = parsedUrl.port;
  }

  request_options = extend(request_options, {
    method: method,
    headers: {
      'Content-Type': content_type,
      'User-Agent': utils.getUserAgent()
    }
  });

  if (oauth_token) {
    request_options.headers.Authorization = `Bearer ${oauth_token}`;
  } else {
    request_options.auth = key + ":" + secret
  }

  if (options.agent != null) {
    request_options.agent = options.agent;
  }

  let proxy = options.api_proxy || config().api_proxy;
  if (!isEmpty(proxy)) {
    if (!request_options.agent && agent) {
      request_options.agent = agent;
    } else if (!request_options.agent) {
      request_options.agent = new https.Agent(proxy);
    } else {
      console.warn("Proxy is set, but request uses a custom agent, proxy is ignored.");
    }
  }
  if (method !== "GET") {
    request_options.headers['Content-Length'] = Buffer.byteLength(query_params);
  }
  handle_response = function (res) {
    const { debug = false } = config();
    // Never attach credentials to errors. The agent's sockets also hold the raw Authorization header.
    const sanitizedOptions = { ...request_options, headers: { ...request_options.headers } };
    delete sanitizedOptions.auth;
    delete sanitizedOptions.agent;
    delete sanitizedOptions.headers.Authorization;

    // Capture X-Request-Id from response headers for debugging
    const requestId = res.headers['x-request-id'];

    if (includes([200, 400, 401, 403, 404, 409, 420, 429, 500], res.statusCode)) {
      let buffer = "";
      let error = false;
      res.on("data", function (d) {
        buffer += d;
        return buffer;
      });
      res.on("end", function () {
        let result;
        if (error) {
          return;
        }
        try {
          result = JSON.parse(buffer);
        } catch (e) {
          result = {
            error: {
              message: "Server return invalid JSON response. Status Code " + res.statusCode
            }
          };
        }

        if (result.error) {
          result.error.http_code = res.statusCode;
          // Include request_id in errors when debug mode is enabled
          if (debug && requestId) {
            result.error.request_id = requestId;
          }
        } else {
          if (res.headers["x-featureratelimit-limit"]) {
            result.rate_limit_allowed = parseInt(res.headers["x-featureratelimit-limit"]);
          }
          if (res.headers["x-featureratelimit-reset"]) {
            result.rate_limit_reset_at = new Date(res.headers["x-featureratelimit-reset"]);
          }
          if (res.headers["x-featureratelimit-remaining"]) {
            result.rate_limit_remaining = parseInt(res.headers["x-featureratelimit-remaining"]);
          }
          // Include request_id in success responses when debug mode is enabled
          if (debug && requestId) {
            result.request_id = requestId;
          }
        }

        if (result.error) {
          deferred.reject(Object.assign({
            request_options: sanitizedOptions,
            query_params
          }, result));
        } else {
          deferred.resolve(result);
        }
        if (typeof callback === "function") {
          callback(result);
        }
      });
      res.on("error", function (e) {
        error = true;
        let err_obj = {
          error: {
            message: e,
            http_code: res.statusCode,
            request_options: sanitizedOptions,
            query_params
          }
        };
        // Include request_id in network errors when debug mode is enabled
        if (debug && requestId) {
          err_obj.error.request_id = requestId;
        }
        deferred.reject(err_obj.error);
        if (typeof callback === "function") {
          callback(err_obj);
        }
      });
    } else {
      let err_obj = {
        error: {
          message: "Server returned unexpected status code - " + res.statusCode,
          http_code: res.statusCode,
          request_options: sanitizedOptions,
          query_params
        }
      };
      // Include request_id in unexpected status code errors when debug mode is enabled
      if (debug && requestId) {
        err_obj.error.request_id = requestId;
      }
      deferred.reject(err_obj.error);
      if (typeof callback === "function") {
        callback(err_obj);
      }
    }
  };

  const request = https.request(request_options, handle_response);
  request.on("error", function (e) {
    deferred.reject(e);
    return typeof callback === "function" ? callback({ error: e }) : void 0;
  });
  request.setTimeout(ensureOption(options, "timeout", 60000));
  if (method !== "GET") {
    request.write(query_params);
  }
  request.end();
  return deferred.promise;
}

module.exports = execute_request;
