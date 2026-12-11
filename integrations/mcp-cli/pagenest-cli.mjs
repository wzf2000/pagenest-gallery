#!/usr/bin/env node
// Zero-dependency Node.js 22 CLI for PageNest Gallery.
import {
  PageNestError,
  createShareLink,
  listAlbums,
  resolveConfig,
  searchImages,
  uploadFiles,
} from './pagenest-client.mjs';

function usage() {
  return [
    'PageNest Gallery CLI (zero-dependency Node.js 22+)',
    '',
    'Configuration precedence:',
    '  1. CLI flags (--url, --token)',
    '  2. Environment variables (PAGENEST_URL, PAGENEST_TOKEN)',
    '  3. ~/.config/pagenest/config.json ({ "url": "...", "token": "..." })',
    '',
    'Commands:',
    '  upload <file...> [--album <id>] [--visibility public|unlisted|private] [--title <t>] [--description <d>] [--format url|markdown|json]',
    '  search <query> [--scope public|mine] [--limit <n>] [--page <n>] [--sort newest|oldest|title|size] [--json]',
    '  albums list [--scope public|mine] [--json]',
    '  share create --type image|album --id <id> [--label <l>] [--password <p>] [--no-download] [--expires <1h|1d|7d|30d|90d|1y>] [--json]',
    '',
    'Global flags:',
    '  --url <origin>    PageNest server URL',
    '  --token <token>   PageNest API token (gw_...)',
    '  --help, -h        Show help',
  ].join('\n');
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '--no-download') {
      flags.noDownload = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new PageNestError(`Flag --${key} requires a value.`, { code: 'INVALID_ARGS' });
        }
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positionals.length === 0) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const command = positionals[0];
  const config = await resolveConfig({
    url: flags.url,
    token: flags.token,
  });

  if (command === 'upload') {
    const files = positionals.slice(1);
    const format = flags.json ? 'json' : (flags.format || 'url');
    if (!['url', 'markdown', 'json'].includes(format)) {
      throw new PageNestError('Format must be url, markdown, or json.', { code: 'INVALID_ARGS' });
    }
    const items = await uploadFiles(config, files, {
      albumId: flags.album,
      visibility: flags.visibility || 'public',
      title: flags.title,
      description: flags.description,
    });
    if (format === 'json') {
      process.stdout.write(`${JSON.stringify({ ok: true, items }, null, 2)}\n`);
    } else if (format === 'markdown') {
      process.stdout.write(`${items.map((item) => item.markdown).join('\n')}\n`);
    } else {
      process.stdout.write(`${items.map((item) => item.url).join('\n')}\n`);
    }
    return;
  }

  if (command === 'search') {
    const query = positionals.slice(1).join(' ');
    const result = await searchImages(config, {
      query,
      scope: flags.scope || 'public',
      limit: flags.limit !== undefined ? Number(flags.limit) : 20,
      page: flags.page !== undefined ? Number(flags.page) : 1,
      sort: flags.sort || 'newest',
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    } else if (!result.items.length) {
      process.stdout.write('No matching images found.\n');
    } else {
      for (const item of result.items) {
        process.stdout.write(`${item.id}\t${item.title}\t${item.url}\t${item.viewer_url}\n`);
      }
    }
    return;
  }

  if (command === 'albums') {
    const sub = positionals[1];
    if (sub !== 'list') {
      throw new PageNestError('Unknown albums subcommand. Use: albums list', { code: 'INVALID_ARGS' });
    }
    const result = await listAlbums(config, {
      scope: flags.scope || (config.token ? 'mine' : 'public'),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    } else if (!result.items.length) {
      process.stdout.write('No albums found.\n');
    } else {
      for (const alb of result.items) {
        process.stdout.write(`${alb.id}\t${alb.title}\t(${alb.image_count} images, ${alb.effective_visibility})\t${alb.url}\n`);
      }
    }
    return;
  }

  if (command === 'share') {
    const sub = positionals[1];
    if (sub !== 'create') {
      throw new PageNestError('Unknown share subcommand. Use: share create', { code: 'INVALID_ARGS' });
    }
    const share = await createShareLink(config, {
      targetType: flags.type,
      targetId: flags.id,
      label: flags.label,
      password: flags.password,
      allowDownload: !flags.noDownload,
      expiresIn: flags.expires,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, share }, null, 2)}\n`);
    } else {
      process.stdout.write(`${share.url}\n`);
    }
    return;
  }

  throw new PageNestError(`Unknown command "${command}". Run with --help for usage.`, { code: 'INVALID_ARGS' });
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = error?.code === 'INVALID_ARGS' ? 2 : 1;
});
