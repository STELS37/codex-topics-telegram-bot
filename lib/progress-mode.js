'use strict';

function progressModeLines(options = {}) {
  const autoEnabled = Boolean(options.autoEnabled);
  const managedCampaign = Boolean(options.managedCampaign);
  const compactionRecovery = Boolean(options.compactionRecovery);
  const retryingCurrentTurn = Boolean(options.retryingCurrentTurn);
  const perpetual = Boolean(options.perpetual);

  if (autoEnabled) {
    return [
      'Режим: `Auto включено` · бот может создавать следующие ходы',
      managedCampaign
        ? (perpetual
          ? 'Конец текущего цикла: проверенный план (`COMPLETE` + проверка требований); затем автоматически начнётся новый цикл улучшений'
          : 'Окончание кампании: только после проверенного плана (`COMPLETE` + успешная проверка требований)')
        : 'Окончание текущего хода не завершает кампанию: после ответа будет создан следующий управляемый ход'
    ];
  }

  if (compactionRecovery) {
    return [
      'Режим: `Auto выключено` · продолжается тот же пользовательский ход',
      'Сессия заменена после сжатия контекста; задача и накопленный прогресс сохранены, новый автономный ход не создаётся'
    ];
  }

  if (retryingCurrentTurn) {
    return [
      'Режим: `Auto выключено` · повторяется тот же незавершённый ход',
      'После непустого финального ответа бот остановится и не создаст следующий автономный ход'
    ];
  }

  return [
    'Режим: `Auto выключено` · выполняется один текущий ход',
    'Окончание: непустой финальный ответ модели; после него новый автономный ход не запускается'
  ];
}

module.exports = { progressModeLines };
