const PlanoEstudoItem = require("../models/plano-estudo-item.model");
const User = require("../models/user.model");
const { syncCouponsForStudents } = require("./cupom.service");
const eventoAoVivoService = require("./evento-ao-vivo.service");
const {
  addCalendarDaysInSaoPaulo,
  createDateInSaoPaulo,
  getDateKeyInSaoPaulo,
  getDayOfWeekInSaoPaulo,
  getEndOfDayInSaoPaulo,
  getMonthRangeInSaoPaulo,
  parseDateInSaoPaulo,
} = require("../config/timezone");
const {
  buildPagination,
  createHttpError,
  addMinutesToDate,
  getEntityId,
  getDurationMinutes,
  getFirstValue,
  normalizeText,
  omitUndefined,
  parseBoundedText,
  parseObjectId,
  parseOptionalText,
  parsePagination,
  parsePeriod,
  parseRequiredText,
  parseStudyDurationMinutes,
  toIsoDate,
} = require("./domain-utils");

const STUDENT_ROLE = "aluno";
const ACTIVE_STATUS = "ativo";
const INACTIVE_STATUS = "inativo";
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function pad(value) {
  return String(value).padStart(2, "0");
}

function toDateKeyFromDate(value) {
  return getDateKeyInSaoPaulo(value);
}

function getCurrentDateKey(referenceDate = new Date()) {
  return toDateKeyFromDate(referenceDate);
}

function normalizeDateKey(value, fieldName) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !DATE_KEY_PATTERN.test(value.trim())) {
    throw createHttpError(`${fieldName} deve estar no formato YYYY-MM-DD.`, 400);
  }
  return value.trim();
}

function addDaysToDateKey(dateKey, amount) {
  const reference = addCalendarDaysInSaoPaulo(`${dateKey}T00:00`, amount);
  return reference ? toDateKeyFromDate(reference) : null;
}

function getDateKeyDifferenceInDays(startDateKey, endDateKey) {
  if (!startDateKey || !endDateKey) return null;
  const startDate = addCalendarDaysInSaoPaulo(`${startDateKey}T00:00`, 0);
  const endDate = addCalendarDaysInSaoPaulo(`${endDateKey}T00:00`, 0);
  if (!startDate || !endDate || Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return null;
  return Math.floor((endDate.getTime() - startDate.getTime()) / 86400000);
}

function buildDefaultScoreWindowStartKey(plannedDateKey) {
  const reference = addCalendarDaysInSaoPaulo(`${plannedDateKey}T00:00`, 0);
  if (!reference) return plannedDateKey;
  const daysFromSunday = getDayOfWeekInSaoPaulo(reference);
  const weekStart = addCalendarDaysInSaoPaulo(reference, -(daysFromSunday || 0));
  return weekStart ? toDateKeyFromDate(weekStart) : plannedDateKey;
}

function getEffectivePlannedDateKey(item) {
  return normalizeDateKey(item && item.plannedDateKey, "plannedDateKey") || toDateKeyFromDate(item && item.startAt);
}

function getEffectiveScoreWindowStartKey(item) {
  const explicit = normalizeDateKey(item && item.scoreWindowStartKey, "scoreWindowStartKey");
  if (explicit) return explicit;
  const plannedDateKey = getEffectivePlannedDateKey(item);
  return plannedDateKey ? buildDefaultScoreWindowStartKey(plannedDateKey) : null;
}

function resolvePlannedDateKey(payload, startAt) {
  return normalizeDateKey(payload.plannedDateKey || payload.dataPlanejada, "plannedDateKey") || toDateKeyFromDate(startAt);
}

function getExplicitScoreWindowStartKey(payload) {
  return normalizeDateKey(payload.scoreWindowStartKey || payload.janelaPontuacaoInicio, "scoreWindowStartKey");
}

function doesScoreWindowContainDateKey(scoreWindowStartKey, plannedDateKey) {
  if (!scoreWindowStartKey || !plannedDateKey) return false;
  const scoreWindowEndKey = addDaysToDateKey(scoreWindowStartKey, 6);
  return scoreWindowStartKey <= plannedDateKey && scoreWindowEndKey >= plannedDateKey;
}

function resolveScoreWindowStartKey(payload, plannedDateKey, currentItem) {
  const explicit = getExplicitScoreWindowStartKey(payload);
  if (explicit) return explicit;
  if (!currentItem) return buildDefaultScoreWindowStartKey(plannedDateKey);

  const currentPlannedDateKey = getEffectivePlannedDateKey(currentItem);
  const currentScoreWindowStartKey = getEffectiveScoreWindowStartKey(currentItem);
  const currentDefaultStartKey = currentPlannedDateKey ? buildDefaultScoreWindowStartKey(currentPlannedDateKey) : null;

  if (plannedDateKey !== currentPlannedDateKey && (!currentScoreWindowStartKey || currentScoreWindowStartKey === currentDefaultStartKey)) {
    return buildDefaultScoreWindowStartKey(plannedDateKey);
  }

  return currentScoreWindowStartKey || buildDefaultScoreWindowStartKey(plannedDateKey);
}

async function findExistingScoreWindowStartKey(alunoId, plannedDateKey, itemIdToIgnore) {
  const filters = {
    aluno: alunoId,
    deletedAt: null,
    status: ACTIVE_STATUS,
  };

  if (itemIdToIgnore) {
    filters._id = { $ne: itemIdToIgnore };
  }

  let query = PlanoEstudoItem.find(filters);
  if (typeof query.select === "function") {
    query = query.select("aluno startAt plannedDateKey scoreWindowStartKey completedAt");
  }
  const items = await query.sort({ startAt: 1 }).lean();
  const matchingKeys = (items || [])
    .map((item) => getEffectiveScoreWindowStartKey(item))
    .filter((scoreWindowStartKey) => doesScoreWindowContainDateKey(scoreWindowStartKey, plannedDateKey))
    .sort((left, right) => right.localeCompare(left));

  return matchingKeys[0] || null;
}

function getChecklistPointsForDelay(delayDays) {
  if (!Number.isFinite(delayDays) || delayDays < 0) return 0;
  if (delayDays <= 1) return 3;
  if (delayDays <= 4) return 2;
  if (delayDays <= 7) return 1;
  return 0;
}

function getChecklistScoreLabel(points) {
  if (points === 3) return "Concluído até 1 dia após o planejado";
  if (points === 2) return "Concluído entre 2 e 4 dias após o planejado";
  if (points === 1) return "Concluído entre 5 e 7 dias após o planejado";
  return "Concluído fora do prazo de pontuação";
}

function assertChecklistCompletionAllowed(plannedDateKey, completedAt) {
  if (!plannedDateKey || !completedAt) return;
  const currentDateKey = getCurrentDateKey();
  if (!currentDateKey) return;
  if (plannedDateKey > currentDateKey) {
    throw createHttpError("Só é possível concluir tarefas de hoje ou de datas anteriores.", 400);
  }
}

function buildChecklistSummary(items = []) {
  const daysByKey = new Map();
  let totalCompletedTasks = 0;

  (items || []).forEach((item) => {
    const plannedDateKey = getEffectivePlannedDateKey(item);
    if (!plannedDateKey) return;

    const currentDay = daysByKey.get(plannedDateKey) || {
      inicio: plannedDateKey,
      fim: plannedDateKey,
      dataPlanejada: plannedDateKey,
      totalTarefas: 0,
      tarefasConcluidas: 0,
      concluidoNoDia: false,
      dataConclusao: null,
      diasAtraso: null,
      pontos: 0,
      faixaPontuacao: null,
      pontuado: false,
    };

    currentDay.totalTarefas += 1;

    if (item.completedAt) {
      currentDay.tarefasConcluidas += 1;
      totalCompletedTasks += 1;
      const completedAt = item.completedAt instanceof Date ? item.completedAt : new Date(item.completedAt);
      if (!Number.isNaN(completedAt.getTime())) {
        const completedDateKey = toDateKeyFromDate(completedAt);
        if (!currentDay.dataConclusao || completedDateKey > currentDay.dataConclusao) {
          currentDay.dataConclusao = completedDateKey;
        }
      }
    }

    daysByKey.set(plannedDateKey, currentDay);
  });

  const semanas = Array.from(daysByKey.values())
    .map((day) => {
      const concluidoNoDia = day.totalTarefas > 0 && day.tarefasConcluidas === day.totalTarefas;
      const diasAtraso = concluidoNoDia ? getDateKeyDifferenceInDays(day.dataPlanejada, day.dataConclusao) : null;
      const pontos = concluidoNoDia ? getChecklistPointsForDelay(diasAtraso) : 0;
      return {
        ...day,
        diasComCheck: concluidoNoDia ? 1 : 0,
        concluidoNoDia,
        diasAtraso,
        pontos,
        pontuado: pontos > 0,
        faixaPontuacao: concluidoNoDia ? getChecklistScoreLabel(pontos) : null,
      };
    })
    .sort((left, right) => right.dataPlanejada.localeCompare(left.dataPlanejada));

  const diasConcluidos = semanas.filter((day) => day.concluidoNoDia).length;
  const diasPontuados = semanas.filter((day) => day.pontuado).length;

  return {
    totalTarefas: items.length,
    tarefasConcluidas: totalCompletedTasks,
    diasComCheck: diasConcluidos,
    diasPlanejados: semanas.length,
    diasConcluidos,
    diasPontuados,
    totalPontos: semanas.reduce((total, semana) => total + Number(semana.pontos || 0), 0),
    semanas,
  };
}

function buildChecklistSummaryByStudent(items = []) {
  const groupedByStudent = new Map();

  (items || []).forEach((item) => {
    const studentId = getEntityId(item && item.aluno);
    if (!studentId) return;
    const currentItems = groupedByStudent.get(studentId) || [];
    currentItems.push(item);
    groupedByStudent.set(studentId, currentItems);
  });

  return new Map(
    Array.from(groupedByStudent.entries()).map(([studentId, studentItems]) => [studentId, buildChecklistSummary(studentItems)])
  );
}

function buildPlanningStudentMap(items = []) {
  const studentsById = new Map();

  (items || []).forEach((item) => {
    const studentId = getEntityId(item && item.aluno);
    if (!studentId || !item || !item.aluno || typeof item.aluno !== "object") return;
    studentsById.set(studentId, item.aluno);
  });

  return studentsById;
}

function buildPlanningItemFilters(filters = {}) {
  const query = {
    deletedAt: null,
    status: filters.status || ACTIVE_STATUS,
  };

  if (filters.alunoId || filters.studentId) {
    query.aluno = filters.alunoId || filters.studentId;
  } else if (Array.isArray(filters.alunoIds || filters.studentIds) && (filters.alunoIds || filters.studentIds).length > 0) {
    query.aluno = { $in: filters.alunoIds || filters.studentIds };
  }

  if (filters.startDate || filters.endDate) {
    query.startAt = {};
    if (filters.startDate) query.startAt.$gte = filters.startDate;
    if (filters.endDate) query.startAt.$lte = filters.endDate;
  }

  return query;
}

async function findPlanningItemsByFilters(filters = {}) {
  let query = PlanoEstudoItem.find(buildPlanningItemFilters(filters));
  if (typeof query.select === "function") {
    query = query.select("aluno startAt plannedDateKey scoreWindowStartKey completedAt");
  }
  query = query.sort({ startAt: 1 });
  if (filters.populateAluno) {
    query = query.populate({ path: "aluno", select: "name email role status turmas" });
  }
  return query.lean();
}

async function getChecklistSummaryFromFilters(filters = {}) {
  const items = await findPlanningItemsByFilters(filters);
  return buildChecklistSummary(items || []);
}

async function getChecklistSummaryByStudentContext(filters = {}) {
  const items = await findPlanningItemsByFilters(filters);
  return {
    items,
    summaryByStudent: buildChecklistSummaryByStudent(items || []),
    studentsById: buildPlanningStudentMap(items || []),
  };
}

function serializeItem(item) {
  const plannedDateKey = getEffectivePlannedDateKey(item);
  const scoreWindowStartKey = getEffectiveScoreWindowStartKey(item);
  return {
    id: getEntityId(item),
    title: item.title,
    titulo: item.title,
    notes: item.notes,
    observacoes: item.notes,
    startAt: toIsoDate(item.startAt),
    dataInicio: toIsoDate(item.startAt),
    endAt: toIsoDate(item.endAt),
    dataFim: toIsoDate(item.endAt),
    durationMinutes: getDurationMinutes(item.startAt, item.endAt),
    tempoEstudoMinutos: getDurationMinutes(item.startAt, item.endAt),
    plannedDateKey,
    dataPlanejada: plannedDateKey,
    scoreWindowStartKey,
    janelaPontuacaoInicio: scoreWindowStartKey,
    scoreWindowEndKey: scoreWindowStartKey ? addDaysToDateKey(scoreWindowStartKey, 6) : null,
    janelaPontuacaoFim: scoreWindowStartKey ? addDaysToDateKey(scoreWindowStartKey, 6) : null,
    completed: Boolean(item.completedAt),
    concluido: Boolean(item.completedAt),
    completedAt: toIsoDate(item.completedAt),
    concluidoEm: toIsoDate(item.completedAt),
    color: item.color,
    status: item.status,
    alunoId: getEntityId(item.aluno),
    source: "pessoal",
    editable: true,
    readOnly: false,
  };
}

async function assertStudent(authenticatedUserId, message) {
  const user = await User.findById(authenticatedUserId).lean();
  if (!user) throw createHttpError("Usuário autenticado não encontrado.", 404);
  if (normalizeText(user.role) !== STUDENT_ROLE) throw createHttpError(message, 403);
  return user;
}

function parseDateField(value, fieldName) {
  if (!value) return null;
  const date = parseDateInSaoPaulo(value);
  if (Number.isNaN(date.getTime())) throw createHttpError(`${fieldName} deve ser uma data válida.`, 400);
  return date;
}

function assertValidPeriod(startAt, endAt) {
  if (startAt && endAt && startAt > endAt) {
    throw createHttpError("dataInicio não pode ser posterior à dataFim.", 400);
  }
}

async function createItem(authenticatedUserId, payload = {}) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode cadastrar itens do plano de estudo.");

  const startAt = parseDateField(payload.startAt || payload.dataInicio || payload.startDate, "dataInicio");
  if (!startAt) throw createHttpError("dataInicio é obrigatória.", 400);
  const durationValue = getFirstValue(payload, ["durationMinutes", "tempoEstudoMinutos", "duracaoMinutos", "tempoEstudo"]);
  const durationMinutes = parseStudyDurationMinutes(durationValue);
  const endAt = durationMinutes === undefined
    ? parseDateField(payload.endAt || payload.dataFim || payload.endDate, "dataFim")
    : addMinutesToDate(startAt, durationMinutes);
  const plannedDateKey = resolvePlannedDateKey(payload, startAt);
  const explicitScoreWindowStartKey = getExplicitScoreWindowStartKey(payload);
  const existingScoreWindowStartKey = await findExistingScoreWindowStartKey(authenticatedUserId, plannedDateKey);
  const scoreWindowStartKey = explicitScoreWindowStartKey || existingScoreWindowStartKey || buildDefaultScoreWindowStartKey(plannedDateKey);
  assertValidPeriod(startAt, endAt);

  const item = await PlanoEstudoItem.create({
    aluno: authenticatedUserId,
    title: parseBoundedText(payload.title || payload.titulo, "Título", 160),
    notes: parseBoundedText(payload.notes || payload.observacoes, "Observações", 4000, { required: false }) || null,
    startAt,
    endAt,
    plannedDateKey,
    scoreWindowStartKey,
    completedAt: null,
    color: parseOptionalText(payload.color, "Cor") || "#8502ab",
    status: ACTIVE_STATUS,
  });

  return serializeItem(item.toObject());
}

async function listItems(authenticatedUserId, query = {}) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode consultar itens do plano de estudo.");

  const filters = buildStudentItemFilters(authenticatedUserId, query);
  // O check-list precisa carregar todos os itens ativos para calcular pendencias,
  // pontuacao e incluir os planejamentos mais recentes quando ha muitos registros.
  const { page, limit, skip } = parsePagination(query, { maxLimit: 500 });
  const [total, itens] = await Promise.all([
    PlanoEstudoItem.countDocuments(filters),
    PlanoEstudoItem.find(filters).sort({ startAt: 1 }).skip(skip).limit(limit).lean(),
  ]);

  return {
    total,
    pagination: buildPagination(total, page, limit),
    itens: itens.map(serializeItem),
  };
}

function buildStudentItemFilters(authenticatedUserId, query = {}) {
  const filters = { aluno: authenticatedUserId, deletedAt: null };
  if (query.status) filters.status = String(query.status).trim();
  const period = parsePeriod(query);
  if (period.startDate || period.endDate) {
    filters.startAt = {};
    if (period.startDate) filters.startAt.$gte = period.startDate;
    if (period.endDate) filters.startAt.$lte = period.endDate;
  }

  return filters;
}

async function listAgendaItems(authenticatedUserId, query = {}) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode consultar a agenda do plano de estudo.");
  const filters = buildStudentItemFilters(authenticatedUserId, query);
  const itens = await PlanoEstudoItem.find(filters).sort({ startAt: 1 }).limit(500).lean();

  return itens.map(serializeItem);
}

async function getItem(authenticatedUserId, itemId) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode visualizar itens do plano de estudo.");
  const id = parseObjectId(itemId, "Item deve ser um identificador válido.");
  const item = await PlanoEstudoItem.findOne({ _id: id, aluno: authenticatedUserId, deletedAt: null }).lean();
  if (!item) throw createHttpError("Item do plano de estudo não encontrado.", 404);
  return serializeItem(item);
}

async function updateItem(authenticatedUserId, itemId, payload = {}) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode editar itens do plano de estudo.");
  const id = parseObjectId(itemId, "Item deve ser um identificador válido.");
  const item = await PlanoEstudoItem.findOne({ _id: id, aluno: authenticatedUserId, deletedAt: null });
  if (!item) throw createHttpError("Item do plano de estudo não encontrado.", 404);

  const update = {};
  if (hasPayloadField(payload, ["title", "titulo"])) {
    update.title = parseBoundedText(payload.title ?? payload.titulo, "Título", 160);
  }
  if (hasPayloadField(payload, ["notes", "observacoes"])) {
    update.notes = parseBoundedText(payload.notes ?? payload.observacoes, "Observações", 4000, { required: false }) || null;
  }
  if (hasPayloadField(payload, ["startAt", "dataInicio", "startDate"])) {
    update.startAt = parseDateField(payload.startAt || payload.dataInicio || payload.startDate, "dataInicio");
  }
  const durationValue = getFirstValue(payload, ["durationMinutes", "tempoEstudoMinutos", "duracaoMinutos", "tempoEstudo"]);
  if (durationValue !== undefined) {
    const durationMinutes = parseStudyDurationMinutes(durationValue);
    update.endAt = addMinutesToDate(update.startAt || item.startAt, durationMinutes);
  } else if (hasPayloadField(payload, ["endAt", "dataFim", "endDate"])) {
    update.endAt = parseDateField(payload.endAt || payload.dataFim || payload.endDate, "dataFim");
  }
  const nextPlannedDateKey = hasPayloadField(payload, ["plannedDateKey", "dataPlanejada"]) || update.startAt
    ? resolvePlannedDateKey(payload, update.startAt || item.startAt)
    : getEffectivePlannedDateKey(item);
  if (nextPlannedDateKey) {
    const explicitScoreWindowStartKey = getExplicitScoreWindowStartKey(payload);
    const existingScoreWindowStartKey = await findExistingScoreWindowStartKey(authenticatedUserId, nextPlannedDateKey, id);
    update.plannedDateKey = nextPlannedDateKey;
    const resolvedScoreWindowStartKey = resolveScoreWindowStartKey(payload, nextPlannedDateKey, item);
    const defaultScoreWindowStartKey = buildDefaultScoreWindowStartKey(nextPlannedDateKey);
    update.scoreWindowStartKey =
      explicitScoreWindowStartKey ||
      (resolvedScoreWindowStartKey === defaultScoreWindowStartKey ? existingScoreWindowStartKey || resolvedScoreWindowStartKey : resolvedScoreWindowStartKey);
  }
  if (hasPayloadField(payload, ["color"])) {
    update.color = parseOptionalText(payload.color, "Cor") || "#8502ab";
  }
  if (hasPayloadField(payload, ["completed", "concluido", "completedAt", "concluidoEm"])) {
    const completedFlag = payload.completed ?? payload.concluido;
    if (completedFlag === false || completedFlag === "false" || payload.completedAt === null || payload.concluidoEm === null) {
      update.completedAt = null;
    } else if (completedFlag === true || completedFlag === "true") {
      update.completedAt = new Date();
    } else {
      update.completedAt = parseDateField(payload.completedAt || payload.concluidoEm, "completedAt");
    }
  }
  if (hasPayloadField(payload, ["status"])) {
    update.status = parseRequiredText(payload.status, "Status");
  }

  assertValidPeriod(update.startAt || item.startAt, update.endAt !== undefined ? update.endAt : item.endAt);
  assertChecklistCompletionAllowed(
    update.plannedDateKey || getEffectivePlannedDateKey(item),
    Object.prototype.hasOwnProperty.call(update, "completedAt") ? update.completedAt : item.completedAt
  );

  await PlanoEstudoItem.updateOne({ _id: id }, omitUndefined(update));
  const updated = await PlanoEstudoItem.findById(id).lean();
  await syncCouponsForStudents([authenticatedUserId], { occurredAt: updated && (updated.completedAt || updated.updatedAt || new Date()) });
  return serializeItem(updated);
}

async function deleteItem(authenticatedUserId, itemId) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode excluir itens do plano de estudo.");
  const id = parseObjectId(itemId, "Item deve ser um identificador válido.");
  const item = await PlanoEstudoItem.findOne({ _id: id, aluno: authenticatedUserId, deletedAt: null });
  if (!item) throw createHttpError("Item do plano de estudo não encontrado.", 404);

  await PlanoEstudoItem.updateOne({ _id: id }, { status: INACTIVE_STATUS, deletedAt: new Date() });
  const updated = await PlanoEstudoItem.findById(id).lean();
  await syncCouponsForStudents([authenticatedUserId], { occurredAt: new Date() });
  return serializeItem(updated);
}

function hasPayloadField(payload, fields) {
  return fields.some((field) => Object.prototype.hasOwnProperty.call(payload || {}, field));
}

function buildAgendaCalendarQuery(query = {}) {
  const monthValue = getFirstValue(query, ["month", "mes"]);
  const yearValue = getFirstValue(query, ["year", "ano"]);
  if (monthValue === undefined || yearValue === undefined) return query;

  const month = Number(monthValue);
  const year = Number(yearValue);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000) return query;

  const { start: monthStart } = getMonthRangeInSaoPaulo(year, month);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startWeekday = getDayOfWeekInSaoPaulo(monthStart);
  const monthEnd = createDateInSaoPaulo({ year, month, day: daysInMonth, hour: 23, minute: 59, second: 59, millisecond: 999 });
  const trailingDays = (7 - ((startWeekday + daysInMonth) % 7)) % 7;
  const firstVisibleDate = addCalendarDaysInSaoPaulo(monthStart, -startWeekday);
  const lastVisibleDate = addCalendarDaysInSaoPaulo(monthEnd, trailingDays);

  return {
    ...query,
    startDate: firstVisibleDate.toISOString(),
    endDate: getEndOfDayInSaoPaulo(lastVisibleDate).toISOString(),
  };
}

async function getAgenda(authenticatedUserId, query = {}) {
  await assertStudent(authenticatedUserId, "Apenas aluno pode consultar a agenda do plano de estudo.");
  const agendaQuery = buildAgendaCalendarQuery(query);

  const [eventos, itensResult] = await Promise.all([
    eventoAoVivoService.listEventosForAgenda(authenticatedUserId, agendaQuery),
    listAgendaItems(authenticatedUserId, agendaQuery),
  ]);

  const agenda = [...eventos, ...itensResult].sort((left, right) => {
    return new Date(left.startAt).getTime() - new Date(right.startAt).getTime();
  });

  return {
    total: agenda.length,
    eventosMentoria: eventos.length,
    itensPessoais: itensResult.length,
    agenda,
  };
}

module.exports = {
  buildPlanningStudentMap,
  buildChecklistSummary,
  buildChecklistSummaryByStudent,
  createItem,
  buildAgendaCalendarQuery,
  deleteItem,
  findPlanningItemsByFilters,
  getAgenda,
  listAgendaItems,
  getChecklistPointsForDelay,
  getChecklistSummaryByStudentContext,
  getChecklistSummaryFromFilters,
  getItem,
  listItems,
  serializeItem,
  updateItem,
};
