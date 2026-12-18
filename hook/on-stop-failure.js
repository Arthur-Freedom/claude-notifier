#!/usr/bin/env node
'use strict';
// Claude Code 'StopFailure' hook for Claude Notifier: runs instead of Stop when
// a turn ends on an API error. All logic lives in core.js.
require('./core').runHook('stop-failure').finally(() => process.exit(0));
