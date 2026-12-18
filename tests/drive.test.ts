import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUrl = vi.hoisted(() => vi.fn());

vi.mock('obsidian', () => ({
	Notice: class {},
	requestUrl,
	TAbstractFile: class {},
	TFolder: class {},
}));

import { getDriveClient, splitPath, unSplitPath } from '../helpers/drive';

const createPlugin = () =>
	({
		accessToken: {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		},
		app: { vault: { getName: () => 'Test vault' } },
		settings: { refreshToken: 'refresh-token', rootFolderId: '' },
		saveSettings: vi.fn(async () => undefined),
	}) as never;

describe('Drive path properties', () => {
	it('round-trips paths longer than a Drive property value', () => {
		const path = `${'folder/'.repeat(20)}note.md`;

		expect(unSplitPath(splitPath(path))).toBe(path);
		expect(
			Object.values(splitPath(path)).every((part) => part.length <= 100),
		).toBe(true);
	});

	it('splits Unicode paths by UTF-8 byte length', () => {
		const path = `${'资料/😀/'.repeat(20)}笔记.md`;
		const properties = splitPath(path);
		const encoder = new TextEncoder();

		expect(unSplitPath(properties)).toBe(path);
		expect(Object.keys(properties).length).toBeGreaterThan(1);
		expect(
			Object.values(properties).every(
				(part) => encoder.encode(part).length <= 100,
			),
		).toBe(true);
	});
});

describe('Drive batch deletion', () => {
	beforeEach(() => {
		requestUrl.mockReset();
		requestUrl.mockImplementation(
			async ({ body }: { body?: string | ArrayBuffer }) => {
				const requestBody = typeof body === 'string' ? body : '';
				const requestCount =
					requestBody.match(/^DELETE /gm)?.length ?? 0;
				return {
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: {},
					text: Array.from(
						{ length: requestCount },
						() => 'HTTP/1.1 204 No Content',
					).join('\r\n'),
				};
			},
		);
	});

	it('sends raw multipart/mixed requests instead of FormData', async () => {
		const drive = getDriveClient(createPlugin());

		await expect(drive.batchDelete(['file-1', 'file-2'])).resolves.toBe(
			true,
		);

		const request = requestUrl.mock.calls[0]?.[0] as {
			body: string;
			headers: Record<string, string>;
		};
		const boundary = request.headers['Content-Type']?.split('boundary=')[1];

		expect(boundary).toBeTruthy();
		expect(request.body).toContain(`--${boundary}`);
		expect(request.body).toContain('Content-Type: application/http');
		expect(request.body).toContain(
			'DELETE /drive/v3/files/file-1 HTTP/1.1',
		);
		expect(request.body).not.toContain('Content-Disposition: form-data');
		expect(request.body).toMatch(new RegExp(`--${boundary}--\\r\\n$`));
	});

	it('splits more than 100 deletions into multiple requests', async () => {
		const drive = getDriveClient(createPlugin());
		const ids = Array.from({ length: 101 }, (_, index) => `file-${index}`);

		await expect(drive.batchDelete(ids)).resolves.toBe(true);

		const firstRequest = requestUrl.mock.calls[0]?.[0] as
			{ body?: unknown } | undefined;
		const secondRequest = requestUrl.mock.calls[1]?.[0] as
			{ body?: unknown } | undefined;
		const firstBody =
			typeof firstRequest?.body === 'string' ? firstRequest.body : '';
		const secondBody =
			typeof secondRequest?.body === 'string' ? secondRequest.body : '';

		expect(requestUrl).toHaveBeenCalledTimes(2);
		expect(firstBody.match(/^DELETE /gm)).toHaveLength(100);
		expect(secondBody.match(/^DELETE /gm)).toHaveLength(1);
	});

	it('fails when any nested deletion fails', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: {},
			text: [
				'HTTP/1.1 204 No Content',
				'HTTP/1.1 500 Internal Server Error',
			].join('\r\n'),
		});
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.batchDelete(['file-1', 'broken-file']),
		).resolves.toBeUndefined();
	});
});

describe('Drive root folder persistence', () => {
	it('validates a persisted root once and then reuses it', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: {
				files: [
					{
						id: 'root-id',
						mimeType: 'application/vnd.google-apps.folder',
						trashed: false,
						properties: {
							obsidian: 'vault',
							vault: 'Test vault',
						},
					},
				],
			},
		});
		const plugin = {
			accessToken: {
				token: 'access-token',
				expiresAt: Date.now() + 3_600_000,
			},
			app: { vault: { getName: () => 'Test vault' } },
			settings: {
				refreshToken: 'refresh-token',
			},
			saveSettings: vi.fn(async () => undefined),
		};
		const drive = getDriveClient(plugin as never);

		await expect(drive.getRootFolderId(true)).resolves.toBe('root-id');
		await expect(drive.getRootFolderId()).resolves.toBe('root-id');

		expect(requestUrl).toHaveBeenCalledOnce();
		expect(plugin.saveSettings).toHaveBeenCalledOnce();
	});

	it('treats already deleted files as deleted', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: {},
			text: ['HTTP/1.1 204 No Content', 'HTTP/1.1 404 Not Found'].join(
				'\r\n',
			),
		});
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.batchDelete(['file-1', 'missing-file']),
		).resolves.toBe(true);
	});
});

describe('Drive uploads', () => {
	const sent = () =>
		requestUrl.mock.calls[0]?.[0] as {
			url: string;
			method: string;
			contentType: string;
			body: ArrayBuffer;
		};

	const parse = (request: ReturnType<typeof sent>) => {
		const boundary = request.contentType.split('boundary=')[1] as string;
		const bytes = new Uint8Array(request.body);
		const text = new TextDecoder('latin1').decode(bytes);
		const mediaStart =
			text.indexOf('\r\n\r\n', text.indexOf(`--${boundary}`, 10)) + 4;
		const mediaEnd = text.lastIndexOf(`\r\n--${boundary}--`);
		return { boundary, text, media: bytes.slice(mediaStart, mediaEnd) };
	};

	beforeEach(() => {
		requestUrl.mockReset();
		requestUrl.mockResolvedValue({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: { id: 'new-id' },
			text: '',
		});
	});

	it('uploads the exact bytes as raw multipart/related, without FormData', async () => {
		const content = new Uint8Array([0, 255, 13, 10, 13, 10, 45, 45, 7]);
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.uploadFile(content.buffer, 'a.pdf', 'parent-id', {
				properties: { path: 'a.pdf' },
			}),
		).resolves.toBe('new-id');

		const request = sent();
		const { boundary, text, media } = parse(request);
		expect(request.method).toBe('POST');
		expect(request.contentType).toMatch(/^multipart\/related; boundary=/);
		expect(request.body).toBeInstanceOf(ArrayBuffer);
		expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);
		expect(text).toContain('"name":"a.pdf"');
		expect(text).toContain('"parents":["parent-id"]');
		expect(text).toContain('"vault":"Test vault"');
		expect(text.endsWith(`\r\n--${boundary}--`)).toBe(true);
		expect([...media]).toEqual([...content]);
	});

	it('updates with the exact bytes as raw multipart/related', async () => {
		const content = new Uint8Array([1, 2, 3, 0, 255]);
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.updateFile('file-id', content.buffer, {
				modifiedTime: '2026-12-18T00:00:00.000Z',
			}),
		).resolves.toBe('new-id');

		const request = sent();
		const { text, media } = parse(request);
		expect(request.method).toBe('PATCH');
		expect(request.url).toContain('upload/drive/v3/files/file-id?');
		expect(text).toContain('"modifiedTime":"2026-12-18T00:00:00.000Z"');
		expect([...media]).toEqual([...content]);
	});

	it('still accepts a Blob', async () => {
		const drive = getDriveClient(createPlugin());

		await drive.uploadFile(new Blob(['hello']), 'a.md', 'parent-id');

		expect(parse(sent()).text).toContain('hello');
	});
});

describe('Drive uploads', () => {
	type Call = {
		url: string;
		method: string;
		body: string | ArrayBuffer;
		contentType?: string;
		headers: Record<string, string>;
	};
	const respond = (
		json: unknown,
		headers: Record<string, string> = {},
	): unknown => ({
		status: 200,
		headers,
		arrayBuffer: new ArrayBuffer(0),
		json,
		text: '',
	});
	const find = (haystack: Uint8Array, needle: number[]) =>
		haystack.findIndex((_, index) =>
			needle.every((byte, offset) => haystack[index + offset] === byte),
		);

	it('sends small files as raw multipart with the exact bytes', async () => {
		requestUrl.mockReset();
		requestUrl.mockResolvedValue(respond({ id: 'small-id' }));
		const bytes = [0, 255, 13, 10, 45, 45, 200];

		const id = await getDriveClient(createPlugin()).uploadFile(
			new Uint8Array(bytes).buffer,
			'a.bin',
			'parent-id',
			{ properties: { path: 'a.bin' } },
		);

		const call = requestUrl.mock.calls[0]?.[0] as Call;
		const boundary = call.contentType?.split('boundary=')[1];
		const body = new Uint8Array(call.body as ArrayBuffer);
		const text = new TextDecoder('latin1').decode(body);

		expect(id).toBe('small-id');
		expect(call.url).toContain('uploadType=multipart');
		expect(call.contentType).toMatch(/^multipart\/related; boundary=/);
		expect(text).toContain('"parents":["parent-id"]');
		expect(text).toContain('"vault":"Test vault"');
		expect(text.endsWith(`\r\n--${boundary}--`)).toBe(true);
		expect(find(body, bytes)).toBeGreaterThan(0);
	});

	it('uploads big files through a resumable session', async () => {
		requestUrl.mockReset();
		const sessionUrl =
			'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc';
		requestUrl
			.mockResolvedValueOnce(respond({}, { Location: sessionUrl }))
			.mockResolvedValueOnce(respond({ id: 'big-id' }));
		const size = 6 * 1024 * 1024;

		const id = await getDriveClient(createPlugin()).uploadFile(
			new ArrayBuffer(size),
			'big.pdf',
			'parent-id',
			{ properties: { path: 'big.pdf' } },
		);

		const [start, send] = requestUrl.mock.calls.map(
			([call]) => call as Call,
		) as [Call, Call];
		expect(id).toBe('big-id');
		expect(start.method).toBe('POST');
		expect(start.url).toContain('uploadType=resumable');
		expect(start.headers['X-Upload-Content-Length']).toBe(String(size));
		expect(JSON.parse(start.body as string)).toMatchObject({
			name: 'big.pdf',
			parents: ['parent-id'],
		});
		expect(send.method).toBe('PUT');
		expect(send.url).toBe(sessionUrl);
		expect((send.body as ArrayBuffer).byteLength).toBe(size);
	});

	it('updates big files through a resumable session too', async () => {
		requestUrl.mockReset();
		const sessionUrl =
			'https://www.googleapis.com/upload/drive/v3/files/file-1?uploadType=resumable&upload_id=def';
		requestUrl
			.mockResolvedValueOnce(respond({}, { location: sessionUrl }))
			.mockResolvedValueOnce(respond({ id: 'file-1' }));

		const id = await getDriveClient(createPlugin()).updateFile(
			'file-1',
			new ArrayBuffer(6 * 1024 * 1024),
			{ modifiedTime: '2026-12-18T00:00:00.000Z' },
		);

		const [start, send] = requestUrl.mock.calls.map(
			([call]) => call as Call,
		) as [Call, Call];
		expect(id).toBe('file-1');
		expect(start.method).toBe('PATCH');
		expect(start.url).toContain('files/file-1?uploadType=resumable');
		expect(send.method).toBe('PUT');
		expect(send.url).toBe(sessionUrl);
	});

	it('fails clearly when Drive gives no upload URL', async () => {
		requestUrl.mockReset();
		requestUrl.mockResolvedValue(respond({}));

		await expect(
			getDriveClient(createPlugin()).uploadFile(
				new ArrayBuffer(6 * 1024 * 1024),
				'big.pdf',
				'parent-id',
			),
		).rejects.toThrow('did not return an upload URL');
	});
});
