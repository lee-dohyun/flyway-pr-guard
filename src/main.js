import { run } from './action.js';

run(process.env).then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error) => {
    console.log(`::error::${error.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
    process.exitCode = 1;
  },
);
