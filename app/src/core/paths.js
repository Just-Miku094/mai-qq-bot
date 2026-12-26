import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 根目录按模块位置定位。数据目录在首次加载时读取，保留调用方传入的相对路径。
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
