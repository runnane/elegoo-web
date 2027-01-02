import winston from 'winston';
import path from 'path';
import { mkdirSync } from 'fs';

const { combine, timestamp, printf, colorize, json } = winston.format;

let eventLogger: winston.Logger | null = null;

const prettyConsole = printf(({ level, message, timestamp: ts, module: mod, ...rest }) => {
  const prefix = mod ? `[${mod}]` : '';
  const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
  return `${ts} ${level} ${prefix} ${message}${extra}`;
});

/**
 * The one root logger, console-only until `initLogger` adds the files.
 *
 * It is **reconfigured in place, never replaced** (ELEG-260). Most modules take their
 * logger at module level, and ESM evaluates those imports before `index.ts` can call
 * `initLogger`. A child writes through the root it was made from, so replacing the root
 * left every such module on the console alone, missing from service.log and error.log.
 */
const logger = winston.createLogger({
  level: 'info',
  format: combine(timestamp({ format: 'YYYY-MM-DD HH:mm:ss' })),
  transports: [
    new winston.transports.Console({
      format: combine(colorize(), prettyConsole),
    }),
  ],
});

export function initLogger(dataDir: string): winston.Logger {
  const logDir = path.join(dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });

  logger.configure({
    level: 'info',
    format: combine(timestamp({ format: 'YYYY-MM-DD HH:mm:ss' })),
    transports: [
      new winston.transports.Console({
        format: combine(colorize(), prettyConsole),
      }),
      new winston.transports.File({
        filename: path.join(logDir, 'service.log'),
        format: combine(json()),
        maxsize: 5 * 1024 * 1024, // 5 MB
        maxFiles: 5,
        tailable: true,
      }),
      new winston.transports.File({
        filename: path.join(logDir, 'error.log'),
        level: 'warn',
        format: combine(json()),
        maxsize: 2 * 1024 * 1024, // 2 MB
        maxFiles: 3,
        tailable: true,
      }),
    ],
  });

  // Separate logger for printer events (print start/stop, errors, layer milestones)
  const eventLine = printf(({ message, timestamp: ts }) => `${ts} ${message}`);
  eventLogger = winston.createLogger({
    level: 'info',
    format: combine(timestamp({ format: 'YYYY-MM-DD HH:mm:ss' })),
    transports: [
      new winston.transports.File({
        filename: path.join(logDir, 'events.log'),
        format: combine(eventLine),
        maxsize: 2 * 1024 * 1024, // 2 MB
        maxFiles: 3,
        tailable: true,
      }),
    ],
  });

  return logger;
}

export function getLogger(module?: string): winston.Logger {
  return module ? logger.child({ module }) : logger;
}

export function getEventLogger(): winston.Logger | null {
  return eventLogger;
}
