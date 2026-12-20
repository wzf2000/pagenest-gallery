#!/usr/bin/env node
// Zero-dependency Node.js 22 CLI for PageNest Gallery.
import {
  PageNestError,
  createAlbum,
  createShareLink,
  deleteImage,
  getImage,
  listAlbums,
  resolveConfig,
  searchImages,
  syncDirectory,
  triggerAiAnalyze,
  updateImage,
  uploadFiles,
  watchDirectory,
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
    '  sync <dir> [--album <id>] [--recursive] [--watch] [--visibility public|unlisted|private] [--state <file>] [--dry-run] [--json]',
    '  search <query> [--scope public|mine] [--limit <n>] [--page <n>] [--sort newest|oldest|title|size] [--json]',
    '  get <id> [--json]',
    '  update <id> [--title <t>] [--description <d>] [--visibility public|unlisted|private] [--album <id>] [--tags a,b] [--favorite true|false] [--json]',
    '  delete <id> [--permanent] [--json]',
    '  albums list [--scope public|mine] [--json]',
    '  albums create <title> [--description <d>] [--visibility public|unlisted|private] [--parent <id>] [--sort recent|oldest|captured|title|manual] [--json]',
    '  share create --type image|album --id <id> [--label <l>] [--password <p>] [--no-download] [--expires <1h|1d|7d|30d|90d|1y>] [--json]',
    '  ai analyze <id> [--tasks caption,tags,ocr] [--json]',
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
    if (arg === '--permanent') {
      flags.permanent = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--recursive') {
      flags.recursive = true;
      continue;
    }
    if (arg === '--watch') {
      flags.watch = true;
      continue;
    }
    if (arg === '--dry-run') {
      flags.dryRun = true;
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

  if (command === 'sync') {
    const dir = positionals[1];
    if (!dir) {
      throw new PageNestError('Usage: sync <dir> [--album <id>] [--recursive] [--watch] [--visibility public|unlisted|private] [--state <file>] [--dry-run] [--json]', { code: 'INVALID_ARGS' });
    }
    const syncOptions = {
      albumId: flags.album,
      recursive: Boolean(flags.recursive),
      visibility: flags.visibility || 'public',
      statePath: flags.state,
      dryRun: Boolean(flags.dryRun),
    };
    const printSummary = (result) => {
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (!result.ok && result.error) {
        process.stderr.write(`Sync error: ${result.error}\n`);
      } else if (result.dry_run) {
        process.stdout.write(
          `Dry run: ${result.would_upload} would upload, ${result.skipped_cache} skipped (cache), ${result.skipped_preflight} skipped (preflight), ${result.albums_to_create.length} albums to create.\n`,
        );
      } else {
        process.stdout.write(
          `Synced ${result.directory}: ${result.uploaded} uploaded, ${result.skipped_cache} skipped (cache), ${result.skipped_preflight} skipped (preflight), ${result.albums_created.length} albums created.\n`,
        );
      }
    };
    if (flags.watch) {
      const handle = await watchDirectory(config, dir, syncOptions, printSummary);
      await new Promise((resolveStop) => {
        const stop = () => {
          handle.close();
          resolveStop();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return;
    }
    const result = await syncDirectory(config, dir, syncOptions);
    printSummary(result);
    if (!result.ok) process.exitCode = 1;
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

  if (command === 'get') {
    const id = positionals[1];
    if (!id) {
      throw new PageNestError('Usage: get <id> [--json]', { code: 'INVALID_ARGS' });
    }
    const image = await getImage(config, id);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, image }, null, 2)}\n`);
    } else {
      process.stdout.write(`${image.id}\t${image.title}\t${image.effective_visibility}\t${image.url}\n`);
    }
    return;
  }

  if (command === 'update') {
    const id = positionals[1];
    if (!id) {
      throw new PageNestError('Usage: update <id> [--title ...] [--description ...] [--visibility ...] [--album ...] [--tags a,b] [--favorite true|false] [--json]', { code: 'INVALID_ARGS' });
    }
    const options = {};
    if (Object.hasOwn(flags, 'title')) options.title = flags.title;
    if (Object.hasOwn(flags, 'description')) options.description = flags.description;
    if (Object.hasOwn(flags, 'visibility')) options.visibility = flags.visibility;
    if (Object.hasOwn(flags, 'album')) options.albumId = flags.album === '' ? null : flags.album;
    if (Object.hasOwn(flags, 'tags')) {
      options.tags = flags.tags === ''
        ? []
        : flags.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    }
    if (Object.hasOwn(flags, 'favorite')) {
      const rawFav = String(flags.favorite).trim().toLowerCase();
      if (rawFav === 'true' || rawFav === '1') {
        options.favorite = true;
      } else if (rawFav === 'false' || rawFav === '0') {
        options.favorite = false;
      } else {
        throw new PageNestError('--favorite must be true or false.', { code: 'INVALID_ARGS' });
      }
    }
    const image = await updateImage(config, id, options);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, image }, null, 2)}\n`);
    } else {
      process.stdout.write(`${image.id}\t${image.title}\t${image.effective_visibility}\n`);
    }
    return;
  }

  if (command === 'delete') {
    const id = positionals[1];
    if (!id) {
      throw new PageNestError('Usage: delete <id> [--permanent] [--json]', { code: 'INVALID_ARGS' });
    }
    const result = await deleteImage(config, id, { permanent: Boolean(flags.permanent) });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(result.trashed ? `Moved ${id} to recycle bin.\n` : `Permanently deleted ${id}.\n`);
    }
    return;
  }

  if (command === 'albums') {
    const sub = positionals[1];
    if (sub === 'create') {
      const title = positionals.slice(2).join(' ').trim();
      if (!title) {
        throw new PageNestError('Usage: albums create <title> [--description ...] [--visibility ...] [--parent ...] [--sort ...] [--json]', { code: 'INVALID_ARGS' });
      }
      const album = await createAlbum(config, {
        title,
        description: flags.description,
        visibility: flags.visibility || 'public',
        parentId: flags.parent,
        defaultSort: flags.sort,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, album }, null, 2)}\n`);
      } else {
        process.stdout.write(`${album.id}\t${album.title}\t${album.url}\n`);
      }
      return;
    }
    if (sub !== 'list') {
      throw new PageNestError('Unknown albums subcommand. Use: albums list | albums create', { code: 'INVALID_ARGS' });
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

  if (command === 'ai') {
    const sub = positionals[1];
    const id = positionals[2];
    if (sub !== 'analyze' || !id) {
      throw new PageNestError('Unknown ai subcommand. Use: ai analyze <id> [--tasks caption,tags,ocr] [--json]', { code: 'INVALID_ARGS' });
    }
    const tasks = Object.hasOwn(flags, 'tasks')
      ? flags.tasks.split(',').map((t) => t.trim()).filter(Boolean)
      : undefined;
    const result = await triggerAiAnalyze(config, id, { tasks });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (!result.enabled) {
      process.stdout.write(`${result.message}\n`);
    } else if (result.already_queued) {
      process.stdout.write(`AI analysis already queued for ${id} (job ${result.job?.id || 'pending'}).\n`);
    } else {
      process.stdout.write(`Queued AI analysis for ${id} (job ${result.job?.id || 'pending'}).\n`);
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
