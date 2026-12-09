import { TypesafeClientService } from '@infra/typesafe/typesafe-client.service';
import { TYPESAFE_ERROR_KIND, TypesafeRequestError } from '@infra/typesafe/typesafe.types';

describe('TypesafeClientService', () => {
  const request = {
    model: 'jev-1.14.0',
    state: { candidate_message: '你好' },
    questions: {
      abuse: { type: 'noul' as const, instructions: 'abuse?' },
      complaint_risk: { type: 'noul' as const, instructions: 'complaint?' },
    },
  };
  const config = (key = 'apikey_test') => ({
    get: jest.fn((name: string, fallback?: unknown) =>
      name === 'TYPESAFE_API_KEY' ? key : fallback,
    ),
  });
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => jest.restoreAllMocks());

  async function expectKind(promise: Promise<unknown>, kind: string) {
    await expect(promise).rejects.toBeInstanceOf(TypesafeRequestError);
    await promise.catch((error: TypesafeRequestError) => expect(error.kind).toBe(kind));
  }

  it('posts the request with bearer auth and returns one probability per question', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        model: 'jev-1.14.0',
        answers: {
          abuse: { type: 'noul', noul: 0.97 },
          complaint_risk: { type: 'noul', noul: 0.02 },
        },
        usage: { input_tokens: 812, output_tokens: 40 },
      }),
    );
    const client = new TypesafeClientService(config() as never);

    const result = await client.systemOne(request, 1_500);

    expect(result).toEqual({
      model: 'jev-1.14.0',
      nouls: { abuse: 0.97, complaint_risk: 0.02 },
      inputTokens: 812,
      latencyMs: expect.any(Number),
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer apikey_test' });
    expect(JSON.parse(init.body)).toEqual(request);
  });

  const relayConfig = (relayKey = 'relay-test') =>
    new Map([
      ['TYPESAFE_PROVIDER', 'ohmygpt'],
      ['OHMYGPT_JEV_API_KEY', relayKey],
      ['TYPESAFE_API_KEY', 'direct-test'],
    ]);

  it('sends the relay alias with its own credential and verifies the served snapshot', async () => {
    const client = new TypesafeClientService(relayConfig() as never);
    const answers = {
      abuse: { type: 'noul', noul: 0.97 },
      complaint_risk: { type: 'noul', noul: 0.02 },
    };
    fetchSpy.mockResolvedValueOnce(jsonResponse({ model: request.model, answers }));
    expect((await client.systemOne(request, 1500)).model).toBe(request.model);
    const [url, options] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://cn2us02.opapi.win/v1/systemone');
    expect(options.headers.Authorization).toBe('Bearer relay-test');
    expect(options.redirect).toBe('error');
    expect(JSON.parse(options.body)).toEqual({ ...request, model: 'typesafe/jev-latest' });
    fetchSpy.mockResolvedValueOnce(jsonResponse({ model: 'jev-other', answers }));
    await expectKind(client.systemOne(request, 1500), TYPESAFE_ERROR_KIND.INVALID_RESPONSE);
  });

  it('requires the selected relay credential even if a direct key is present', async () => {
    const client = new TypesafeClientService(relayConfig('') as never);
    await expectKind(client.systemOne(request, 1500), TYPESAFE_ERROR_KIND.UNCONFIGURED);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses to send without an API key', async () => {
    const client = new TypesafeClientService(config('') as never);
    expect(client.isConfigured()).toBe(false);
    await expectKind(client.systemOne(request, 1_500), TYPESAFE_ERROR_KIND.UNCONFIGURED);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps non-2xx responses (rate limit / overload) to http errors with status', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ detail: 'echoed candidate message' }, 529));
    const client = new TypesafeClientService(config() as never);
    const promise = client.systemOne(request, 1_500);
    await expectKind(promise, TYPESAFE_ERROR_KIND.HTTP);
    await promise.catch((error: TypesafeRequestError) => {
      expect(error.status).toBe(529);
      expect(error.message).not.toContain('echoed candidate message');
    });
  });

  it('classifies invalid JSON as an invalid response without echoing the body', async () => {
    fetchSpy.mockResolvedValue(new Response('echoed candidate message'));
    const client = new TypesafeClientService(config() as never);
    const promise = client.systemOne(request, 1_500);
    await expectKind(promise, TYPESAFE_ERROR_KIND.INVALID_RESPONSE);
    await expect(promise).rejects.not.toThrow('echoed candidate message');
  });

  it.each([
    ['missing question', { model: 'jev-1.14.0', answers: { abuse: { type: 'noul', noul: 0.1 } } }],
    [
      'probability out of range',
      {
        model: 'jev-1.14.0',
        answers: {
          abuse: { type: 'noul', noul: 1.2 },
          complaint_risk: { type: 'noul', noul: 0.1 },
        },
      },
    ],
    ['malformed body', { answers: 'nope' }],
    [
      'wrong answer type',
      {
        model: 'jev-1.14.0',
        answers: {
          abuse: { type: 'choice', noul: 0.95 },
          complaint_risk: { type: 'noul', noul: 0.1 },
        },
      },
    ],
  ])('rejects %s as invalid_response', async (_label, body) => {
    fetchSpy.mockResolvedValue(jsonResponse(body));
    const client = new TypesafeClientService(config() as never);
    await expectKind(client.systemOne(request, 1_500), TYPESAFE_ERROR_KIND.INVALID_RESPONSE);
  });

  it('aborts and reports timeout when the service does not answer within budget', async () => {
    fetchSpy.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const client = new TypesafeClientService(config() as never);
    await expectKind(client.systemOne(request, 50), TYPESAFE_ERROR_KIND.TIMEOUT);
  });

  it('reports connection failures as network errors', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
    const client = new TypesafeClientService(config() as never);
    await expectKind(client.systemOne(request, 1_500), TYPESAFE_ERROR_KIND.NETWORK);
  });

  it('keeps the deadline active after response headers arrive', async () => {
    fetchSpy.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason));
        },
      });
      return new Response(body);
    });
    const client = new TypesafeClientService(config() as never);
    await expectKind(client.systemOne(request, 50), TYPESAFE_ERROR_KIND.TIMEOUT);
  });
});
