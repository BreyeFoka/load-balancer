import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ConfigError } from '../src/errors.ts';
import { formatFromPath, parseConfigText, serializeConfig } from '../src/format.ts';
import { MINIMAL_YAML } from './helpers.ts';

describe('formatFromPath', () => {
  it('detects JSON by extension and defaults everything else to YAML', () => {
    assert.equal(formatFromPath('/etc/lb.json'), 'json');
    assert.equal(formatFromPath('/etc/LB.JSON'), 'json');
    assert.equal(formatFromPath('/etc/lb.yaml'), 'yaml');
    assert.equal(formatFromPath('/etc/lb.yml'), 'yaml');
    assert.equal(formatFromPath('/etc/lb'), 'yaml');
  });
});

describe('parseConfigText', () => {
  it('parses valid YAML', () => {
    const config = parseConfigText(MINIMAL_YAML, 'yaml');

    assert.equal(config.version, 1);
    assert.equal(config.pools['api']?.backends[0]?.host, '10.0.0.1');
    assert.equal(config.listeners[0]?.name, 'web');
  });

  it('parses valid JSON', () => {
    const config = parseConfigText(
      JSON.stringify({
        version: 1,
        pools: { api: { backends: ['10.0.0.1:8080'] } },
        listeners: [
          { name: 'web', protocol: 'http', bind: { port: 8080 }, defaultPool: 'api' },
        ],
      }),
      'json',
    );

    assert.equal(config.pools['api']?.backends[0]?.port, 8080);
  });

  it('reports a syntax error as a ConfigError, not a raw parser throw', () => {
    assert.throws(
      () => parseConfigText('pools: [unclosed', 'yaml', '/etc/lb.yaml'),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /not valid YAML/);
        assert.equal(error.source, '/etc/lb.yaml');
        return true;
      },
    );
  });

  it('reports an empty file distinctly', () => {
    assert.throws(
      () => parseConfigText('', 'yaml', '/etc/lb.yaml'),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /is empty/);
        return true;
      },
    );
  });

  it('reports schema problems with their paths', () => {
    const invalid = `
version: 1
pools:
  api:
    backends:
      - 10.0.0.1:8080
listeners:
  - name: web
    protocol: http
    bind:
      port: 8080
    defaultPool: nope
`;

    assert.throws(
      () => parseConfigText(invalid, 'yaml'),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.deepEqual(
          error.issues.map((issue) => issue.path),
          ['listeners.0.defaultPool'],
        );
        return true;
      },
    );
  });

  it('formats issues into readable multi-line output', () => {
    const invalid = 'version: 1\npools:\n  api:\n    backends: []\n';
    let caught: unknown;
    try {
      parseConfigText(invalid, 'yaml', '/etc/lb.yaml');
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof ConfigError, 'expected a ConfigError');
    const text = caught.format();
    assert.match(text, /\/etc\/lb\.yaml is not a valid config/);
    assert.match(text, /pools\.api\.backends:/);
  });
});

describe('serializeConfig', () => {
  it('round-trips YAML through parse and serialise unchanged', () => {
    const original = parseConfigText(MINIMAL_YAML, 'yaml');
    const reparsed = parseConfigText(serializeConfig(original, 'yaml'), 'yaml');

    assert.deepEqual(reparsed, original);
  });

  it('round-trips JSON through parse and serialise unchanged', () => {
    const original = parseConfigText(MINIMAL_YAML, 'yaml');
    const reparsed = parseConfigText(serializeConfig(original, 'json'), 'json');

    assert.deepEqual(reparsed, original);
  });

  it('writes defaults out explicitly, so the saved file is self-documenting', () => {
    const config = parseConfigText(MINIMAL_YAML, 'yaml');
    const yaml = serializeConfig(config, 'yaml');

    assert.match(yaml, /outlierDetection:/);
    assert.match(yaml, /optimisticStart: true/);
  });
});
