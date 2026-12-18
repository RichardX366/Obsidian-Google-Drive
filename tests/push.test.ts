import { describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => [] as string[]);

vi.mock('obsidian', () => {
	class Element {
		createEl() {
			return new Element();
		}
		createDiv() {
			return new Element();
		}
		createSpan() {
			return new Element();
		}
		setText() {}
		addClass() {}
		empty() {}
		append() {}
	}
	class Modal {
		app: unknown;
		contentEl = new Element();
		constructor(app: unknown) {
			this.app = app;
		}
		setTitle() {}
		open() {
			const confirm = buttons.find((button) => button.text === 'Confirm');
			void confirm?.click?.();
		}
		close() {
			(this as { onClose?: () => void }).onClose?.();
		}
	}
	const buttons: { text?: string; click?: () => void | Promise<void> }[] = [];
	class Setting {
		constructor(_element: unknown) {}
		addButton(configure: (button: unknown) => void) {
			const state: { text?: string; click?: () => void | Promise<void> } = {};
			const button = {
				setButtonText(text: string) {
					state.text = text;
					return button;
				},
				setCta: () => button,
				setDisabled: () => button,
				onClick(click: () => void | Promise<void>) {
					state.click = click;
					return button;
				},
			};
			configure(button);
			buttons.push(state);
			return this;
		}
	}
	class TFile {
		path: string;
		name: string;
		parent?: { path: string };
		constructor(path = '', parent?: { path: string }) {
			this.path = path;
			this.name = path.split('/').at(-1) ?? path;
			this.parent = parent;
		}
	}
	class TFolder extends TFile {}
	return {
		Modal,
		Notice: class {
			constructor(message: string) {
				notices.push(message);
			}
		},
		Setting,
		TFile,
		TFolder,
		setIcon: vi.fn(),
		requestUrl: vi.fn(),
		TAbstractFile: class {},
	};
});

import { TFile, TFolder } from 'obsidian';
import { ConfirmUndoModal, push } from '../helpers/push';

describe('push', () => {
	it('does nothing while another sync is running', async () => {
		const plugin = { syncing: true, startSync: vi.fn() };

		await push(plugin as never);

		expect(plugin.startSync).not.toHaveBeenCalled();
	});

	it('pushes creates, modifications, and deletions as one complete sync', async () => {
		const root = { path: '' };
		const folder = new TFolder();
		const created = new TFile();
		const modified = new TFile();
		Object.assign(folder, { path: 'folder', name: 'folder', parent: root });
		Object.assign(created, {
			path: 'folder/new.md',
			name: 'new.md',
			parent: folder,
		});
		Object.assign(modified, {
			path: 'changed.md',
			name: 'changed.md',
			parent: root,
		});
		const files = new Map<string, TFile | TFolder>([
			[folder.path, folder],
			[created.path, created],
			[modified.path, modified],
		]);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValue([]),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'created-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true) },
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				operations: {
					'deleted.md': 'delete',
					folder: 'create',
					'folder/new.md': 'create',
					'changed.md': 'modify',
				},
				driveIdToPath: {
					'deleted-id': 'deleted.md',
					'changed-id': 'changed.md',
					'data-id': '.config/plugins/google-drive-sync/data.json',
				},
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => {
				plugin.syncing = false;
				return true;
			}),
			abortSync: vi.fn(),
		};

		await push(plugin as never);

		expect(drive.batchDelete).toHaveBeenCalledWith(['deleted-id']);
		expect(drive.getRootFolderId).toHaveBeenCalledWith(true);
		expect(drive.createFolder).toHaveBeenCalled();
		expect(drive.uploadFile).toHaveBeenCalled();
		expect(drive.updateFile).toHaveBeenCalledWith(
			'changed-id',
			expect.any(ArrayBuffer),
			expect.any(Object),
		);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.endSync).toHaveBeenCalledWith(syncNotice, false);
	});
});

describe('ConfirmUndoModal', () => {
	it('undoes a local create by trashing the created file', async () => {
		const file = { path: 'note.md' };
		const modal = Object.create(
			ConfirmUndoModal.prototype,
		) as ConfirmUndoModal;
		Object.assign(modal, {
			app: { vault: { getAbstractFileByPath: vi.fn(() => file) } },
			t: { deleteFile: vi.fn(async () => undefined) },
		});

		await modal.handleCreate('note.md');

		expect(modal.t.deleteFile).toHaveBeenCalledWith(file);
	});
});

describe('push with deletions Drive no longer knows about', () => {
	it('completes the push and clears the stuck operations', async () => {
		const searchFiles = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{ id: 'leftover-id', properties: { path: 'leftover.md' } },
			]);
		const drive = {
			searchFiles,
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true) },
					getAllLoadedFiles: vi.fn(() => []),
				},
			},
			accessToken: { token: 'access' },
			settings: {
				operations: { 'gone.md': 'delete', 'leftover.md': 'delete' },
				driveIdToPath: {},
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => ({ setMessage: vi.fn() })),
			endSync: vi.fn(async () => true),
			abortSync: vi.fn(),
		};

		await push(plugin as never, true);

		expect(drive.batchDelete).toHaveBeenCalledWith(['leftover-id']);
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.endSync).toHaveBeenCalled();
	});
});

describe('undoing a delete Drive no longer knows about', () => {
	it('forgets the stale ID without trying to download it', async () => {
		const getFile = vi.fn();
		const driveIdToPath: Record<string, string> = { stale: 'gone.md' };
		const modal = Object.create(
			ConfirmUndoModal.prototype,
		) as ConfirmUndoModal;
		Object.assign(modal, {
			t: {
				settings: { driveIdToPath },
				drive: { searchFiles: vi.fn(async () => []), getFile },
			},
			filePathToId: { 'gone.md': 'stale' },
		});

		await modal.handleDelete(['gone.md']);

		expect(getFile).not.toHaveBeenCalled();
		expect(driveIdToPath).toEqual({});
	});
});

const createPlugin = ({
	operations,
	driveIdToPath = {},
	files,
	drive,
}: {
	operations: Record<string, string>;
	driveIdToPath?: Record<string, string>;
	files: (TFile | TFolder)[];
	drive: Record<string, unknown>;
}) => {
	const byPath = new Map(files.map((file) => [file.path, file]));
	const plugin = {
		syncing: false,
		app: {
			vault: {
				configDir: '.config',
				adapter: { exists: vi.fn(async () => true) },
				getAllLoadedFiles: vi.fn(() => files),
				getAbstractFileByPath: vi.fn((path: string) =>
					byPath.get(path),
				),
				getFileByPath: vi.fn((path: string) => byPath.get(path)),
				readBinary: vi.fn(async () => new ArrayBuffer(1)),
			},
		},
		accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
		settings: {
			operations,
			driveIdToPath,
			lastSyncedAt: 0,
			changesToken: 'changes',
		},
		drive: {
			searchFiles: vi.fn(async () => []),
			getChanges: vi.fn(async () => []),
			getRootFolderId: vi.fn(async () => 'root-id'),
			getConfigFilesToSync: vi.fn(async () => []),
			...drive,
		},
		saveSettings: vi.fn(async () => undefined),
		startSync: vi.fn(async () => {
			plugin.syncing = true;
			return { setMessage: vi.fn(), hide: vi.fn() };
		}),
		endSync: vi.fn(async () => {
			plugin.syncing = false;
			return true;
		}),
		abortSync: vi.fn(() => {
			plugin.syncing = false;
		}),
	};
	return plugin;
};

const rootFile = (path: string) => {
	const file = new TFile();
	Object.assign(file, { path, name: path, parent: { path: '/' } });
	return file;
};

describe('push failures', () => {
	it('keeps going when one upload fails and reports which one', async () => {
		notices.length = 0;
		const uploadFile = vi
			.fn()
			.mockRejectedValueOnce(new Error('boom'))
			.mockResolvedValueOnce('b-id');
		const plugin = createPlugin({
			operations: { 'a.md': 'create', 'b.md': 'create' },
			files: [rootFile('a.md'), rootFile('b.md')],
			drive: { uploadFile },
		});

		await push(plugin as never, true);

		expect(uploadFile).toHaveBeenCalledTimes(2);
		expect(plugin.settings.driveIdToPath).toEqual({ 'b-id': 'b.md' });
		expect(plugin.settings.operations).toEqual({ 'a.md': 'create' });
		expect(plugin.endSync).toHaveBeenCalled();
		expect(notices.some((n) => /1 failure.*a\.md.*boom/.test(n))).toBe(
			true,
		);
		expect(notices).not.toContain('Sync complete!');
	});

	it('does not upload children of a folder that failed', async () => {
		const folder = new TFolder();
		Object.assign(folder, {
			path: 'docs',
			name: 'docs',
			parent: { path: '/' },
		});
		const note = new TFile();
		Object.assign(note, {
			path: 'docs/a.md',
			name: 'a.md',
			parent: folder,
		});
		const uploadFile = vi.fn(async (_blob: Blob, _name: string) => 'id');
		const plugin = createPlugin({
			operations: { docs: 'create', 'docs/a.md': 'create' },
			files: [folder, note],
			drive: {
				createFolder: vi.fn(async () => {
					throw new Error('folder boom');
				}),
				uploadFile,
			},
		});

		await push(plugin as never, true);

		expect(uploadFile.mock.calls.some((call) => call[1] === 'a.md')).toBe(
			false,
		);
		expect(plugin.settings.operations['docs/a.md']).toBe('create');
	});

	it('shows an error and stops syncing on an unexpected failure', async () => {
		notices.length = 0;
		const plugin = createPlugin({
			operations: { 'a.md': 'create' },
			files: [rootFile('a.md')],
			drive: {
				getRootFolderId: vi.fn(async () => {
					throw new Error('network down');
				}),
			},
		});

		await push(plugin as never, true);

		expect(notices).toContain('Push failed: network down');
		expect(plugin.abortSync).toHaveBeenCalled();
		expect(plugin.settings.operations).toEqual({ 'a.md': 'create' });
	});
});
