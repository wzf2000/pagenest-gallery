<?php
declare(strict_types=1);

namespace Gallery\Migration;

/** CLI-only coordinator for the descriptor-fenced, snapshot-bound source pruner. */
final class SourcePruner
{
    public function __construct(
        private readonly string $snapshot,
        private readonly string $target,
        private readonly string $sourceRoot,
        private readonly ?string $proof = null,
    ) {}

    public function run(bool $execute = false, int $limit = 100000, ?string $report = null): array
    {
        if (PHP_SAPI !== 'cli' || !function_exists('proc_open') || $limit < 1 || $limit > 100000) {
            throw new \RuntimeException('SOURCE_PRUNE_ARGUMENTS_INVALID');
        }
        $process = proc_open(['/usr/bin/python3', '-B', __DIR__ . '/source_pruner.py'],
            [0=>['pipe','r'], 1=>['pipe','w'], 2=>['pipe','w']], $pipes);
        if (!is_resource($process)) throw new \RuntimeException('SOURCE_PRUNE_WORKER_UNAVAILABLE');
        try {
            $input = json_encode(['snapshot'=>$this->snapshot, 'target'=>$this->target,
                'source_root'=>$this->sourceRoot, 'proof'=>$this->proof,
                'execute'=>$execute, 'limit'=>$limit, 'report'=>$report], JSON_THROW_ON_ERROR);
            $offset = 0;
            while ($offset < strlen($input)) {
                $written = fwrite($pipes[0], substr($input, $offset));
                if ($written === false || $written === 0) throw new \RuntimeException('SOURCE_PRUNE_WORKER_INPUT_FAILED');
                $offset += $written;
            }
            fclose($pipes[0]); unset($pipes[0]);
            $output = stream_get_contents($pipes[1], 1048577);
            fclose($pipes[1]); unset($pipes[1]);
            // The worker prints only anonymous error codes. Never forward an
            // interpreter traceback, raw path or source record to the caller.
            stream_get_contents($pipes[2]); fclose($pipes[2]); unset($pipes[2]);
            $status = proc_close($process); $process = null;
            $data = is_string($output) && strlen($output) <= 1048576 ? json_decode($output, true, 32, JSON_THROW_ON_ERROR) : null;
            if (!is_array($data) || !is_bool($data['ok'] ?? null) || ($status === 0) !== $data['ok']) {
                throw new \RuntimeException('SOURCE_PRUNE_WORKER_FAILED');
            }
            return $data;
        } finally {
            foreach ($pipes as $pipe) if (is_resource($pipe)) fclose($pipe);
            if (is_resource($process)) { proc_terminate($process); proc_close($process); }
        }
    }
}
