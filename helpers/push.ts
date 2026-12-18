import type ObsidianGoogleDrive from '../main';
import { Modal, Notice, setIcon, Setting, TFile, TFolder } from 'obsidian';
import {
	batchAsync,
	fileNameFromPath,
	describeError,
	findByPaths,
	folderMimeType,
	foldersToBatches,
	getSyncMessage,
	splitPath,
	unSplitPath,
} from './drive';
import { pull } from './pull';

export class ConfirmPushModal extends Modal {
	proceed: (res: boolean) => void;

	constructor(
		t: ObsidianGoogleDrive,
		initialOperations: [string, 'create' | 'delete' | 'modify'][],
		proceed: (res: boolean) => void,
	) {
		super(t.app);
		this.proceed = proceed;

		this.setTitle('Push confirmation');
		this.contentEl
			.createEl('p')
			.setText(
				'Do you want to push the following changes to Google Drive:',
			);
		const container = this.contentEl.createDiv();

		const render = (operations: typeof initialOperations) => {
			container.empty();
			operations.map(([path, op]) => {
				const div = container.createDiv();
				div.addClass('operation-container');

				const p = div.createEl('p');
				p.createEl('b').setText(
					`${(op[0] as string).toUpperCase()}${op.slice(1)}`,
				);
				p.createSpan().setText(`: ${path}`);

				if (
					op === 'delete' &&
					operations.some(([file]) => path.startsWith(file + '/'))
				) {
					return;
				}

				const btn = div.createDiv().createEl('button');
				setIcon(btn, 'trash-2');
				btn.onclick = async () => {
					const nestedFiles = operations
						.map(([file]) => file)
						.filter(
							(file) =>
								file.startsWith(path + '/') || file === path,
						);
					const proceed = await new Promise<boolean>((resolve) => {
						new ConfirmUndoModal(
							t,
							op,
							nestedFiles,
							resolve,
						).open();
					});

					if (!proceed) return;

					nestedFiles.forEach(
						(file) => delete t.settings.operations[file],
					);
					const newOperations = operations.filter(
						([file]) => !nestedFiles.includes(file),
					);
					if (!newOperations.length) return this.close();
					render(newOperations);
				};
			});
		};

		render(initialOperations);

		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Confirm')
					.setCta()
					.onClick(() => {
						proceed(true);
						this.close();
					}),
			);
	}

	onClose() {
		this.proceed(false);
	}
}

export class ConfirmUndoModal extends Modal {
	proceed: (res: boolean) => void;
	t: ObsidianGoogleDrive;
	filePathToId: Record<string, string>;

	constructor(
		t: ObsidianGoogleDrive,
		operation: 'create' | 'delete' | 'modify',
		files: string[],
		proceed: (res: boolean) => void,
	) {
		super(t.app);
		this.t = t;
		this.filePathToId = Object.fromEntries(
			Object.entries(this.t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		const operationMap = {
			create: 'creating',
			delete: 'deleting',
			modify: 'modifying',
		};

		this.setTitle('Undo confirmation');
		this.contentEl
			.createEl('p')
			.setText(
				`Are you sure you want to undo ${operationMap[operation]} the following file(s):`,
			);
		this.contentEl.createEl('ul').append(
			...files.map((file) => {
				const li = this.contentEl.createEl('li');
				li.addClass('operation-file');
				li.setText(file);
				return li;
			}),
		);
		this.proceed = proceed;
		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Confirm')
					.setCta()
					.onClick(async () => {
						btn.setDisabled(true);
						if (operation === 'delete') {
							await this.handleDelete(files);
						}
						if (operation === 'create') {
							await this.handleCreate(files[0] as string);
						}
						if (operation === 'modify') {
							await this.handleModify(files[0] as string);
						}
						proceed(true);
						this.close();
					}),
			);
	}

	onClose() {
		this.proceed(false);
	}

	async handleDelete(paths: string[]) {
		const files = await findByPaths(this.t.drive, paths);
		if (!files) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		const pathToFile = Object.fromEntries(
			files.map((file) => [unSplitPath(file.properties), file]),
		);

		const { driveIdToPath } = this.t.settings;
		Object.entries(driveIdToPath).forEach(([id, path]) => {
			if (paths.includes(path)) delete driveIdToPath[id];
		});
		files.forEach((file) => {
			driveIdToPath[file.id] = unSplitPath(file.properties);
		});

		const deletedFolders = paths.filter(
			(path) => pathToFile[path]?.mimeType === folderMimeType,
		);

		if (deletedFolders.length) {
			const batches = foldersToBatches(deletedFolders);

			for (const batch of batches) {
				await Promise.all(
					batch.map((folder) => this.t.createFolder(folder)),
				);
			}
		}

		const deletedFiles = paths.filter(
			(path) =>
				pathToFile[path] &&
				pathToFile[path].mimeType !== folderMimeType,
		);

		await batchAsync(
			deletedFiles.map((path) => async () => {
				const onlineFile = await this.t.drive
					.getFile(pathToFile[path]!.id)
					.arrayBuffer();
				if (!onlineFile) {
					new Notice(
						'An error occurred fetching Google Drive files.',
					);
					return;
				}
				return this.t.createFile(
					path,
					onlineFile,
					pathToFile[path]?.modifiedTime,
				);
			}),
		);
	}

	async handleCreate(path: string) {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!file) return;
		return this.t.deleteFile(file);
	}

	async handleModify(path: string) {
		const file = this.app.vault.getFileByPath(path);
		if (!file) return;

		const [onlineFile, metadata] = await Promise.all([
			this.t.drive
				.getFile(this.filePathToId[path] as string)
				.arrayBuffer(),
			this.t.drive.getFileMetadata(this.filePathToId[path] as string),
		]);
		if (!onlineFile || !metadata) {
			return new Notice('An error occurred fetching Google Drive files.');
		}
		return this.t.modifyFile(file, onlineFile, metadata.modifiedTime);
	}
}

export const push = async (
	t: ObsidianGoogleDrive,
	skipConfirmation = false,
) => {
	if (t.syncing) return;
	const initialOperations = Object.entries(t.settings.operations).sort(
		([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
	); // Alphabetical

	const { vault } = t.app;
	const adapter = vault.adapter;

	const proceed =
		skipConfirmation ||
		(await new Promise<boolean>((resolve) => {
			new ConfirmPushModal(t, initialOperations, resolve).open();
		}));

	if (!proceed) return;

	const syncNotice = await t.startSync();
	try {
		if (!(await pull(t, true))) return;
		if (!(await t.drive.getRootFolderId(true))) {
			new Notice('Could not verify the Google Drive vault folder.');
			return;
		}

		const operations = Object.entries(t.settings.operations);

		const deletes = operations.filter(([_, op]) => op === 'delete');
		const creates = operations.filter(([_, op]) => op === 'create');
		const modifies = operations.filter(([_, op]) => op === 'modify');

		const pathsToIds = Object.fromEntries(
			Object.entries(t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		const configOnDrive = await t.drive.searchFiles({
			include: ['properties'],
			matches: [{ properties: { config: 'true' } }],
		});
		if (!configOnDrive) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		await Promise.all(
			configOnDrive.map(async ({ properties }) => {
				const path = unSplitPath(properties);
				if (!(await adapter.exists(path))) {
					deletes.push([path, 'delete']);
				}
			}),
		);

		if (deletes.length) {
			const deletedPaths = new Set(deletes.map(([path]) => path));
			const found = await findByPaths(t.drive, [...deletedPaths]);
			if (!found) {
				new Notice('An error occurred fetching Google Drive files.');
				return;
			}

			const knownIds = Object.entries(t.settings.driveIdToPath)
				.filter(([_, path]) => deletedPaths.has(path))
				.map(([id]) => id);
			const uniqueIds = [
				...new Set([...knownIds, ...found.map(({ id }) => id)]),
			];
			const deleteRequest = await t.drive.batchDelete(uniqueIds);
			if (!deleteRequest) {
				new Notice('An error occurred deleting Google Drive files.');
				return;
			}
			uniqueIds.forEach((id) => delete t.settings.driveIdToPath[id]);
			deletedPaths.forEach((path) => delete pathsToIds[path]);
		}

		syncNotice.setMessage('Syncing (33%)');

		const failures = new Map<string, unknown>();
		const attempt = async (path: string, action: () => Promise<void>) => {
			try {
				await action();
				delete t.settings.operations[path];
			} catch (error) {
				failures.set(path, error);
				console.error(`Google Drive push failed for ${path}`, error);
			}
		};
		const skipIfParentFailed = (path: string) => {
			for (const failed of failures.keys()) {
				if (path.startsWith(failed + '/')) {
					throw new Error(`Skipped because "${failed}" failed`);
				}
			}
		};
		const uploadNote = async (note: TFile) => {
			const id = await t.drive.uploadFile(
				await vault.readBinary(note),
				note.name,
				note.parent ? pathsToIds[note.parent.path] : undefined,
				{
					properties: splitPath(note.path),
					modifiedTime: new Date().toISOString(),
				},
			);
			if (!id) throw new Error('Google Drive did not return a file ID');
			t.settings.driveIdToPath[id] = note.path;
			pathsToIds[note.path] = id;
		};

		if (creates.length) {
			let completed = 0;
			const files = creates.map(([path]) =>
				vault.getAbstractFileByPath(path),
			);

			const folders = files.filter((file) => file instanceof TFolder);

			if (folders.length) {
				const batches = foldersToBatches(folders);

				for (const batch of batches) {
					await batchAsync(
						batch.map(
							(folder) => () =>
								attempt(folder.path, async () => {
									skipIfParentFailed(folder.path);
									const id = await t.drive.createFolder({
										name: folder.name,
										parent: folder.parent
											? pathsToIds[folder.parent.path]
											: undefined,
										properties: splitPath(folder.path),
										modifiedTime: new Date().toISOString(),
									});
									if (!id) {
										throw new Error(
											'Google Drive did not return a folder ID',
										);
									}

									completed++;
									syncNotice.setMessage(
										getSyncMessage(
											33,
											66,
											completed,
											files.length,
										),
									);

									t.settings.driveIdToPath[id] = folder.path;
									pathsToIds[folder.path] = id;
								}),
						),
					);
				}
			}

			const notes = files.filter((file) => file instanceof TFile);

			await batchAsync(
				notes.map(
					(note) => () =>
						attempt(note.path, async () => {
							skipIfParentFailed(note.path);
							await uploadNote(note);

							completed++;
							syncNotice.setMessage(
								getSyncMessage(33, 66, completed, files.length),
							);
						}),
				),
			);
		}

		if (modifies.length) {
			let completed = 0;

			const files = modifies
				.map(([path]) => vault.getFileByPath(path))
				.filter((file) => file instanceof TFile);

			const pathToId = Object.fromEntries(
				Object.entries(t.settings.driveIdToPath).map(([id, path]) => [
					path,
					id,
				]),
			);

			await batchAsync(
				files.map(
					(file) => () =>
						attempt(file.path, async () => {
							const id = pathToId[file.path];
							if (!id) {
								throw new Error(
									'No Google Drive ID is known for this file. Run "Fix Google Drive paths", then push again',
								);
							}

							const updated = await t.drive.updateFile(
								id,
								await vault.readBinary(file),
								{ modifiedTime: new Date().toISOString() },
							);
							if (!updated) {
								throw new Error(
									'Google Drive did not confirm the update',
								);
							}

							completed++;
							syncNotice.setMessage(
								getSyncMessage(66, 99, completed, files.length),
							);
						}),
				),
			);
		}

		const configFilesToSync = await t.drive.getConfigFilesToSync();

		const foldersToCreate = new Set<string>();
		configFilesToSync.forEach((path) => {
			const parts = path.split('/');
			for (let i = 1; i < parts.length; i++) {
				foldersToCreate.add(parts.slice(0, i).join('/'));
			}
		});

		foldersToCreate.forEach((folder) => {
			if (pathsToIds[folder]) foldersToCreate.delete(folder);
		});

		if (foldersToCreate.size) {
			const batches = foldersToBatches(Array.from(foldersToCreate));

			for (const batch of batches) {
				await batchAsync(
					batch.map((folder) => async () => {
						const id = await t.drive.createFolder({
							name: folder.split('/').pop() || '',
							parent: pathsToIds[
								folder.split('/').slice(0, -1).join('/')
							],
							properties: {
								...splitPath(folder),
								config: 'true',
							},
							modifiedTime: new Date().toISOString(),
						});
						if (!id) {
							new Notice(
								'An error occurred creating Google Drive folders.',
							);
							return;
						}

						t.settings.driveIdToPath[id] = folder;
						pathsToIds[folder] = id;
					}),
				);
			}
		}

		await batchAsync(
			configFilesToSync.map((path) => async () => {
				if (pathsToIds[path]) {
					await t.drive.updateFile(
						pathsToIds[path],
						await adapter.readBinary(path),
						{ modifiedTime: new Date().toISOString() },
					);
					return;
				}

				const id = await t.drive.uploadFile(
					await adapter.readBinary(path),
					fileNameFromPath(path),
					pathsToIds[path.split('/').slice(0, -1).join('/')],
					{
						properties: { ...splitPath(path), config: 'true' },
						modifiedTime: new Date().toISOString(),
					},
				);
				if (!id) {
					new Notice(
						'An error occurred creating Google Drive config files.',
					);
					return;
				}

				t.settings.driveIdToPath[id] = path;
				pathsToIds[path] = id;
			}),
		);

		const dataJsonId =
			pathsToIds[
				vault.configDir + '/plugins/google-drive-sync/data.json'
			];
		if (dataJsonId) {
			await t.drive.updateFile(
				dataJsonId,
				new Blob([JSON.stringify(t.settings, null, 2)]),
				{ modifiedTime: new Date().toISOString() },
			);
		}

		t.settings.operations = Object.fromEntries(
			Object.entries(t.settings.operations).filter(([path]) =>
				failures.has(path),
			),
		);

		if (!(await t.endSync(syncNotice, false))) return;

		if (failures.size) {
			const [path, error] = failures.entries().next().value as [
				string,
				unknown,
			];
			new Notice(
				`Pushed with ${failures.size} failure(s); they stay staged. First: ${path}: ${describeError(error)} (details are in the developer console)`,
				20_000,
			);
			return;
		}

		new Notice('Sync complete!');
	} catch (error) {
		console.error('Google Drive push failed', error);
		new Notice(`Push failed: ${describeError(error)}`, 20_000);
		await t.saveSettings().catch(() => undefined);
	} finally {
		if (t.syncing) t.abortSync(syncNotice);
	}
};
