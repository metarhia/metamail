'use strict';

const SMTP_CODES = Object.freeze({
  serviceReady: '220',
  serviceClosing: '221',
  authSuccessful: '235',
  completed: '250',
  userNotLocal: '251',
  cannotVerifyUser: '252',
  authContinue: '334',
  waitingForInput: '354',
  serviceNotAvailable: '421',
});

module.exports = { SMTP_CODES };
