#!/usr/bin/env node
/**
 * [INPUT]: LaunchAgent arguments and the current Bridge configuration.
 * [OUTPUT]: Background subscription sync or node quality updates.
 * [POS]: No-window entry point for the packaged application.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { loadCliConfig } from '../configuration';
import { syncBridge } from '../engines';
import { assertRuntimeModeConfirmed } from '../runtime-mode';
import { recordActivity } from './storage';
import { runQualityRound } from './quality-run';

const execFileAsync = promisify(execFile);

const getConfigPath = () => {
  const index = process.argv.indexOf('--config');
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const notifyFailure = async (message: string) => {
  if (process.platform !== 'darwin') {
    return;
  }

  const safeMessage = message.replace(/\s+/g, ' ').slice(0, 180);
  await execFileAsync('osascript', [
    '-e',
    'on run argv',
    '-e',
    'display notification (item 1 of argv) with title "Surge VLESS Bridge" subtitle "定时同步失败"',
    '-e',
    'end run',
    safeMessage,
  ]).catch(() => undefined);
};

const main = async () => {
  const configPath = getConfigPath();
  if (!configPath) {
    throw new Error('Missing --config path.');
  }

  const loaded = await loadCliConfig({ cwd: process.cwd(), configPath });
  assertRuntimeModeConfirmed(loaded.config);
  if (process.argv.includes('--quality')) {
    try {
      const result = await runQualityRound(loaded.config, { background: true });
      if (result) console.log(`[${new Date().toISOString()}] 节点优选完成，参与 ${result.nodes.length} 个，移出 ${result.nodes.filter(node => node.excluded).length} 个。`);
    } catch (error) {
      console.warn(`[${new Date().toISOString()}] ${error instanceof Error ? error.message : '优选未完成。'}`);
      process.exitCode = 1;
    }
    return;
  }
  const historyPath = join(dirname(configPath), 'desktop', 'history.json');
  const startedAt = new Date().toISOString();
  console.log(`[${startedAt}] Scheduled sync started (${loaded.config.runtimeMode}).`);

  try {
    const result = await syncBridge(loaded.config);
    const message = `定时同步已完成，引擎 ${loaded.config.runtimeMode}，共 ${result.count} 个节点。`;
    console.log(message);
    await recordActivity(historyPath, {
      action: 'scheduled-sync',
      success: true,
      message,
      output: message,
      count: result.count,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    await recordActivity(historyPath, {
      action: 'scheduled-sync',
      success: false,
      message,
      output: message,
    });
    await notifyFailure(message);
    process.exitCode = 1;
  }
};

void main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  await notifyFailure(message);
  process.exitCode = 1;
});
