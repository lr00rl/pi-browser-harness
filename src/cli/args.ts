// Command-line arguments of bin/pbh, kept apart from main.ts so they can be tested without running the CLI.
export const USAGE = `usage: pbh <command> [--session <name>] [--timeout <seconds>]

  run [file|-]   run a browser script (stdin when no file); see pbh guide
  guide          print the usage guide for this version
  status         the daemon, the Chrome link and this session's tabs
  finish         close this session's tabs
`;

export type Options = { readonly command: string | undefined; readonly file: string | undefined; readonly session: string | undefined; readonly timeoutSeconds: number };

export const parseArgs = (argv: ReadonlyArray<string>): Options | string => {
  let command: string | undefined;
  let file: string | undefined;
  let session: string | undefined;
  let timeoutSeconds = 120;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--session") session = argv[++i];
    else if (a === "--timeout") timeoutSeconds = Number(argv[++i]);
    else if (a === "-h" || a === "--help") return USAGE;
    else if (a !== undefined && command === undefined) command = a;
    else if (a !== undefined && file === undefined) file = a;
    else return `unexpected argument: ${a ?? ""}\n\n${USAGE}`;
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 600) return "--timeout takes 1 to 600 seconds";
  return { command, file, session, timeoutSeconds };
};

