import { App, Notice, TAbstractFile, TFile, TFolder } from "obsidian";
import type { VaultCryptoKeys } from "../atproto/e2ee";
import {
  AtprotoAuthManagerInterface,
  AtprotoSpaceClientInterface,
  PluginSettings,
  SpaceCommit
} from "../types";

export interface SyncPluginContext {
  app: App;
  settings: PluginSettings;
  auth: AtprotoAuthManagerInterface;
  space: AtprotoSpaceClientInterface;
  syncing: boolean;
  e2eeKeys?: VaultCryptoKeys | null;

  saveSettings(): Promise<void>;
  startSync(): boolean;
  endSync(syncNotice?: Notice, commit?: SpaceCommit | null): Promise<void>;
  abortSync(syncNotice?: Notice): void;

  createFolder(path: string): Promise<TFolder | null>;
  createFile(
    path: string,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<TFile | null>;
  modifyFile(
    file: TFile,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<void>;
  upsertFile(
    path: string,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<TFile | null>;
  deleteFile(file: TAbstractFile | string): Promise<boolean>;
  renameFile?(oldPath: string, newPath: string): Promise<boolean>;
  deleteFilesMinimumOperations(paths: string[]): Promise<void>;
  updateStatusBar(text?: string): void;
}
