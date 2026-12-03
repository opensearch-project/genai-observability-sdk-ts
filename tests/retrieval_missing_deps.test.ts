// SPDX-License-Identifier: Apache-2.0
// Copyright OpenSearch Contributors

// The optional dependencies are not installed, or have another module shape.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_CREDENTIALS_MESSAGE, OpenSearchTraceRetriever, optionalModules } from '../src/retrieval.js';
import { startSigV4Stub } from './helpers/sigv4.js';

const real = { ...optionalModules };
// The current @aws-sdk/credential-providers needs Node 20, so package managers skip this optional
// dependency on Node 18: the real chain is read only where it is installed.
const PROVIDERS_INSTALLED = await real.credentialProviders().then(
  () => true,
  () => false,
);
afterEach(() => {
  Object.assign(optionalModules, real);
  vi.unstubAllEnvs();
});
const notInstalled = (name: string) => () => Promise.reject(new Error(`Cannot find package '${name}'`));
const CREDS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-key', sessionToken: 'tok' };

describe('optional dependencies', () => {
  it('UT-RET-060 a missing client fails at construction with the install hint, not at the first query', () => {
    optionalModules.resolveOpensearch = () => {
      throw Object.assign(new Error("Cannot find module '@opensearch-project/opensearch'"), { code: 'MODULE_NOT_FOUND' });
    };
    const error = (() => {
      try {
        new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1' });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toMatch(/npm install @opensearch-project\/opensearch/);
    expect(String((error?.cause as Error).message)).toContain('Cannot find module');
    // A client passed in needs no package.
    expect(() => new OpenSearchTraceRetriever({ client: {} })).not.toThrow();
  });

  it('UT-RET-060 an installed client that fails to load rejects the first query with the hint, and no unhandled rejection', async () => {
    optionalModules.opensearch = notInstalled('@opensearch-project/opensearch');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const unused = new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1' });
      const retriever = new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1' });
      await expect(retriever.listRootSpans()).rejects.toThrow(/npm install @opensearch-project\/opensearch/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unused).toBeDefined();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('UT-RET-061 a missing @aws-sdk/credential-providers is explained, for SigV4 without credentials', async () => {
    optionalModules.credentialProviders = notInstalled('@aws-sdk/credential-providers');
    const retriever = new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1', auth: { type: 'awsSigV4', region: 'us-east-1' } });
    await expect(retriever.listRootSpans()).rejects.toThrow(/'@aws-sdk\/credential-providers' is required/);
  });

  it("UT-RET-002 'awsSigV4' signs with fromNodeProviderChain(), in AWS_DEFAULT_REGION, else AWS_REGION", async () => {
    const chain = vi.fn(() => async () => CREDS);
    optionalModules.credentialProviders = async () => ({ fromNodeProviderChain: chain });
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    vi.stubEnv('AWS_DEFAULT_REGION', 'ap-south-1');
    const stub = await startSigV4Stub({ ...CREDS, region: 'ap-south-1', service: 'es' }, { reply: () => ({}) });
    try {
      await new OpenSearchTraceRetriever({ host: stub.url, auth: 'awsSigV4' }).findEvaluatedTraceIds(['t1']);
      expect(stub.received[0].problem).toBeUndefined();
      expect(chain).toHaveBeenCalledTimes(1);
    } finally {
      await stub.close();
    }
    vi.stubEnv('AWS_DEFAULT_REGION', undefined);
    const other = await startSigV4Stub({ ...CREDS, region: 'eu-west-1', service: 'es' }, { reply: () => ({}) });
    try {
      await new OpenSearchTraceRetriever({ host: other.url, auth: { type: 'awsSigV4' } }).findEvaluatedTraceIds(['t1']);
      expect(other.received[0].problem).toBeUndefined();
    } finally {
      await other.close();
    }
  });

  it.runIf(PROVIDERS_INSTALLED)('UT-RET-002 the real default chain reads credentials from the environment', async () => {
    // Hermetic: environment credentials only, no profile files, SSO or instance metadata.
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDENVEXAMPLE');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'env-secret-key');
    vi.stubEnv('AWS_SESSION_TOKEN', 'env-token');
    vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
    vi.stubEnv('AWS_PROFILE', undefined);
    vi.stubEnv('AWS_DEFAULT_PROFILE', undefined);
    vi.stubEnv('AWS_CONFIG_FILE', '/nonexistent/aws-config');
    vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', '/nonexistent/aws-credentials');
    vi.stubEnv('AWS_WEB_IDENTITY_TOKEN_FILE', undefined);
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', undefined);
    vi.stubEnv('AWS_CONTAINER_CREDENTIALS_FULL_URI', undefined);
    const stub = await startSigV4Stub(
      { accessKeyId: 'AKIDENVEXAMPLE', secretAccessKey: 'env-secret-key', sessionToken: 'env-token', region: 'us-east-2', service: 'aoss' },
      { reply: () => ({}) },
    );
    try {
      const retriever = new OpenSearchTraceRetriever({ host: stub.url, auth: { type: 'awsSigV4', region: 'us-east-2', service: 'aoss' } });
      await retriever.findEvaluatedTraceIds(['t1']);
      expect(stub.received[0].problem).toBeUndefined();
    } finally {
      await stub.close();
    }
  });

  it('UT-RET-001 finds the signer on the default export of a CommonJS interop module', async () => {
    const aws = (await real.opensearchAws()) as { AwsSigv4Signer: (o: unknown) => unknown };
    const signer = vi.fn((o: unknown) => aws.AwsSigv4Signer(o));
    optionalModules.opensearchAws = async () => ({ default: { AwsSigv4Signer: signer } });
    const retriever = new OpenSearchTraceRetriever({ auth: { type: 'awsSigV4', region: 'us-east-1', credentials: CREDS } });
    await (retriever as unknown as { _clientPromise: Promise<unknown> })._clientPromise;
    expect(signer).toHaveBeenCalledWith(expect.objectContaining({ region: 'us-east-1', service: 'es' }));
  });
});

describe('credentials', () => {
  it('UT-RET-005 a default chain that finds none fails with the shared message', async () => {
    optionalModules.credentialProviders = async () => ({
      fromNodeProviderChain: () => async () => {
        throw new Error('Could not load credentials from any providers');
      },
    });
    const retriever = new OpenSearchTraceRetriever({
      host: 'http://127.0.0.1:1',
      queryLanguage: 'dsl',
      maxRetries: 0,
      auth: { type: 'awsSigV4', region: 'us-east-1' },
    });
    const error = (await retriever.listRootSpans().catch((e: Error) => e)) as Error;
    expect(error.message).toBe(NO_CREDENTIALS_MESSAGE);
    expect(String((error.cause as Error).message)).toContain('Could not load credentials');
  });

  it.each([
    ['an expired SSO token', 'The SSO session associated with this profile has expired or is otherwise invalid.'],
    ['AccessDenied on the assumed role', 'User: arn:aws:iam::123456789012:user/u is not authorized to perform: sts:AssumeRole'],
    ['an IMDS timeout', 'TimeoutError: socket hang up'],
  ])('UT-RET-092 a chain failure other than "no credentials" (%s) keeps its own message', async (_kind, message) => {
    optionalModules.credentialProviders = async () => ({
      fromNodeProviderChain: () => async () => {
        throw Object.assign(new Error(message), { name: 'CredentialsProviderError' });
      },
    });
    const retriever = new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1', queryLanguage: 'dsl', maxRetries: 0, auth: { type: 'awsSigV4', region: 'us-east-1' } });
    const error = (await retriever.listRootSpans().catch((e: Error) => e)) as Error;
    expect(error.message).toBe(`Loading AWS credentials failed: ${message}`);
    expect((error.cause as Error).message).toBe(message);
  });

  it('UT-RET-092 a value that is not an Error keeps its text too', async () => {
    optionalModules.credentialProviders = async () => ({
      fromNodeProviderChain: () => async () => {
        throw 'imds down';
      },
    });
    const retriever = new OpenSearchTraceRetriever({ host: 'http://127.0.0.1:1', queryLanguage: 'dsl', maxRetries: 0, auth: { type: 'awsSigV4', region: 'us-east-1' } });
    expect(((await retriever.listRootSpans().catch((e: Error) => e)) as Error).message).toBe('Loading AWS credentials failed: imds down');
  });
});
