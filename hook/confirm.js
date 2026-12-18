'use strict';
// Started (detached, hidden) by the Stop hook for each finish: waits until the
// chat has stayed quiet, then rings it. See core.runConfirm.
// Never outlives its longest wait by much, whatever happens.
setTimeout(() => process.exit(0), 3 * 60 * 1000).unref();
require('./core').runConfirm(process.argv[2]).finally(() => process.exit(0));
