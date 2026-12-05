// 读取配置：进程环境变量优先，其次是项目根目录下的 .env 文件
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEYS = ['AMAP_KEY', 'PORT', 'HOST'];

function loadEnv() {
  const env = {};
  // 进程环境变量优先（systemd 的 EnvironmentFile、临时覆盖端口等）
  for (const k of KEYS) if (process.env[k]?.trim()) env[k] = process.env[k].trim();
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return env;
  // 去掉 BOM、空行、注释、没有 = 的行，以及值两端的引号；Windows 记事本存的换行也能读
  for (const raw of fs.readFileSync(f, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const i = l.indexOf('=');
    if (i < 1) continue;
    const k = l.slice(0, i).trim();
    const v = l.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!(k in env) && v) env[k] = v;
  }
  return env;
}

export const ENV = loadEnv();
