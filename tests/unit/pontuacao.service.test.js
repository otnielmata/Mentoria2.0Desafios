jest.mock("../../src/models/envio-desafio.model", () => ({
  find: jest.fn(),
}));

jest.mock("../../src/models/participante-envio.model", () => ({
  find: jest.fn(),
}));

jest.mock("../../src/models/pontuacao.model", () => ({
  create: jest.fn(),
  find: jest.fn(),
}));

jest.mock("../../src/models/turma.model", () => ({
  find: jest.fn(),
}));

jest.mock("../../src/models/pilar.model", () => ({
  findById: jest.fn(),
}));

jest.mock("../../src/models/user.model", () => ({
  findById: jest.fn(),
  userRoles: {
    admin: "admin",
    student: "aluno",
    teacher: "professor",
  },
}));

jest.mock("../../src/services/audit.service", () => ({
  logDomainEvent: jest.fn(),
}));

jest.mock("../../src/services/cupom.service", () => ({
  getCertificateValidationSourcesByStudentIds: jest.fn(),
  syncCouponsForStudents: jest.fn(),
  validatePendingCouponsForStudents: jest.fn(),
}));

const EnvioDesafio = require("../../src/models/envio-desafio.model");
const ParticipanteEnvio = require("../../src/models/participante-envio.model");
const Pilar = require("../../src/models/pilar.model");
const Pontuacao = require("../../src/models/pontuacao.model");
const Turma = require("../../src/models/turma.model");
const User = require("../../src/models/user.model");
const { logDomainEvent } = require("../../src/services/audit.service");
const {
  getCertificateValidationSourcesByStudentIds,
  syncCouponsForStudents,
  validatePendingCouponsForStudents,
} = require("../../src/services/cupom.service");
const {
  assertNoDuplicateEvidenceScore,
  assertRecurringScoreLimit,
  generatePontuacoesForApprovedEnvio,
  grantExtraPoints,
  shouldApplyLeadershipBonus,
} = require("../../src/services/pontuacao.service");

const ENVIO_ID = "6814f12ab3f34872f7558f41";
const DESAFIO_ID = "6814f12ab3f34872f7558f42";
const OWNER_ID = "6814f12ab3f34872f7558f43";
const PARTICIPANT_ID = "6814f12ab3f34872f7558f44";
const LEGACY_PARTICIPANT_ID = "6814f12ab3f34872f7558f45";
const PILAR_ID = "6814f12ab3f34872f7558f51";

function mockLean(modelMethod, value) {
  const query = {
    select: jest.fn(() => query),
    lean: jest.fn().mockResolvedValue(value),
  };
  modelMethod.mockReturnValue(query);
}

describe("pontuacao.service MR-94", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLean(EnvioDesafio.find, []);
    mockLean(ParticipanteEnvio.find, []);
    mockLean(Pontuacao.find, []);
    mockLean(Turma.find, []);
    Pontuacao.create.mockResolvedValue([]);
    User.findById.mockImplementation((id) =>
      Promise.resolve(id === OWNER_ID ? { _id: OWNER_ID, name: "Ana", email: "ana@email.com", role: "aluno", status: "ativo" } : { _id: id, role: "professor" })
    );
    Pilar.findById.mockResolvedValue({ _id: PILAR_ID, name: "Prática", status: "ativo" });
    syncCouponsForStudents.mockResolvedValue(new Map());
    getCertificateValidationSourcesByStudentIds.mockResolvedValue(new Map());
    validatePendingCouponsForStudents.mockResolvedValue(new Map());
  });

  it("não gera pontuação para envio pendente, reprovado ou em ajuste", async () => {
    await expect(
      generatePontuacoesForApprovedEnvio(
        { _id: ENVIO_ID, aluno: OWNER_ID, status: "pendente", type: "individual" },
        { _id: DESAFIO_ID, points: 10 }
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "Pontuação só pode ser gerada para envio aprovado.",
    });

    expect(Pontuacao.find).not.toHaveBeenCalled();
    expect(Pontuacao.create).not.toHaveBeenCalled();
  });

  it("gera pontuação individual com pontos fixos do desafio aprovado", async () => {
    const result = await generatePontuacoesForApprovedEnvio(
      { _id: ENVIO_ID, aluno: OWNER_ID, status: "aprovado", type: "individual" },
      { _id: DESAFIO_ID, points: 30, difficulty: "dificil" }
    );

    expect(ParticipanteEnvio.find).not.toHaveBeenCalled();
    expect(Pontuacao.create).toHaveBeenCalledWith([
      expect.objectContaining({
        aluno: OWNER_ID,
        desafio: DESAFIO_ID,
        envio: ENVIO_ID,
        pontos: 30,
        motivo: "desafio_dificil",
        source: "envio_desafio",
      }),
    ]);
    expect(result).toEqual({
      pontos: 30,
      pontosPorPilar: [],
      geradas: 1,
      ignoradas: 0,
      alunos: [OWNER_ID],
      bonusLiderancaAplicado: false,
    });
    expect(logDomainEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "pontuacao_gerada",
        aluno: OWNER_ID,
        desafio: DESAFIO_ID,
        envio: ENVIO_ID,
        metadata: expect.objectContaining({ pontos: 30, motivo: "desafio_dificil" }),
      })
    );
    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      occurredAt: expect.any(Date),
    });
    expect(validatePendingCouponsForStudents).not.toHaveBeenCalled();
  });

  it("gera pontuação para responsável e participantes válidos do grupo sem duplicar aluno", async () => {
    mockLean(ParticipanteEnvio.find, [{ aluno: PARTICIPANT_ID }, { aluno: OWNER_ID }]);

    const result = await generatePontuacoesForApprovedEnvio(
      {
        _id: ENVIO_ID,
        aluno: OWNER_ID,
        status: "aprovado",
        type: "grupo",
        participantes: [LEGACY_PARTICIPANT_ID, PARTICIPANT_ID],
      },
      { _id: DESAFIO_ID, points: 20, difficulty: "medio" }
    );

    expect(ParticipanteEnvio.find).toHaveBeenCalledWith({ envio: ENVIO_ID, status: "ativo" });
    expect(Pontuacao.create).toHaveBeenCalledWith([
      expect.objectContaining({ aluno: OWNER_ID, pontos: 20 }),
      expect.objectContaining({ aluno: PARTICIPANT_ID, pontos: 20 }),
      expect.objectContaining({ aluno: LEGACY_PARTICIPANT_ID, pontos: 20 }),
    ]);
    expect(result).toMatchObject({
      pontos: 20,
      geradas: 3,
      ignoradas: 0,
      alunos: [OWNER_ID, PARTICIPANT_ID, LEGACY_PARTICIPANT_ID],
      bonusLiderancaAplicado: false,
    });
    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID, PARTICIPANT_ID, LEGACY_PARTICIPANT_ID], {
      occurredAt: expect.any(Date),
    });
  });

  it("gera pontuação mantendo a distribuição por pilar do desafio", async () => {
    const result = await generatePontuacoesForApprovedEnvio(
      { _id: ENVIO_ID, aluno: OWNER_ID, status: "aprovado", type: "individual" },
      {
        _id: DESAFIO_ID,
        difficulty: "medio",
        pilares: [
          { pilar: "6814f12ab3f34872f7558f51", points: 10 },
          { pilar: "6814f12ab3f34872f7558f52", points: 15 },
        ],
      }
    );

    expect(Pontuacao.create).toHaveBeenCalledWith([
      expect.objectContaining({
        aluno: OWNER_ID,
        pontos: 25,
        pilares: [
          { pilar: "6814f12ab3f34872f7558f51", pontos: 10 },
          { pilar: "6814f12ab3f34872f7558f52", pontos: 15 },
        ],
      }),
    ]);
    expect(result).toMatchObject({
      pontos: 25,
      pontosPorPilar: [
        { pilar: "6814f12ab3f34872f7558f51", pontos: 10 },
        { pilar: "6814f12ab3f34872f7558f52", pontos: 15 },
      ],
      geradas: 1,
      alunos: [OWNER_ID],
    });
    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      occurredAt: expect.any(Date),
    });
  });

  it("soma bônus de apresentação ao vivo para todos os participantes aprovados", async () => {
    mockLean(ParticipanteEnvio.find, [{ aluno: PARTICIPANT_ID }]);

    const result = await generatePontuacoesForApprovedEnvio(
      {
        _id: ENVIO_ID,
        aluno: OWNER_ID,
        status: "aprovado",
        type: "grupo",
        participantes: [],
      },
      { _id: DESAFIO_ID, points: 20, livePresentationPoints: 10, difficulty: "medio" },
      undefined,
      { apresentacaoAoVivo: true }
    );

    expect(Pontuacao.create).toHaveBeenCalledWith([
      expect.objectContaining({ aluno: OWNER_ID, pontos: 30, motivo: "desafio_medio_apresentacao_ao_vivo" }),
      expect.objectContaining({ aluno: PARTICIPANT_ID, pontos: 30, motivo: "desafio_medio_apresentacao_ao_vivo" }),
    ]);
    expect(result).toMatchObject({
      pontos: 30,
      pontosBase: 20,
      bonusApresentacaoAoVivo: 10,
      geradas: 2,
      alunos: [OWNER_ID, PARTICIPANT_ID],
    });
    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID, PARTICIPANT_ID], {
      occurredAt: expect.any(Date),
    });
  });

  it("não aplica bônus de liderança enquanto a configuração do MVP estiver desligada", () => {
    expect(shouldApplyLeadershipBonus()).toBe(false);
  });

  it("cadastra pontuação extra manual para aluno e pilar ativos", async () => {
    Pontuacao.create.mockResolvedValue({
      _id: "6814f12ab3f34872f7558f61",
      aluno: OWNER_ID,
      pontos: 12,
      pilares: [{ pilar: PILAR_ID, pontos: 12 }],
      motivo: "Participação ao vivo",
      source: "pontuacao_extra",
      createdAt: "2026-01-20T10:00:00.000Z",
    });

    const result = await grantExtraPoints("6814f12ab3f34872f7558f40", {
      alunoId: OWNER_ID,
      pilarId: PILAR_ID,
      pontos: 12,
      motivo: "Participação ao vivo",
    });

    expect(Pontuacao.create).toHaveBeenCalledWith(
      expect.objectContaining({
        aluno: OWNER_ID,
        desafio: null,
        pontos: 12,
        pilares: [{ pilar: PILAR_ID, pontos: 12 }],
        motivo: "Participação ao vivo",
        source: "pontuacao_extra",
      })
    );
    expect(Pontuacao.create.mock.calls[0][0].envio).toBeDefined();
    expect(result.pontuacao).toMatchObject({
      aluno: expect.objectContaining({ id: OWNER_ID, name: "Ana" }),
      pilar: expect.objectContaining({ id: PILAR_ID, name: "Prática" }),
      pontos: 12,
      source: "pontuacao_extra",
    });
    expect(logDomainEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "pontuacao_extra_cadastrada",
        aluno: OWNER_ID,
        metadata: expect.objectContaining({ pilar: PILAR_ID, pontos: 12 }),
      })
    );
    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      occurredAt: "2026-01-20T10:00:00.000Z",
    });
  });

  it("valida cupons pendentes quando o desafio aprovado exige certificado postado", async () => {
    const approvedAt = new Date("2026-01-25T14:30:00.000Z");

    await generatePontuacoesForApprovedEnvio(
      { _id: ENVIO_ID, aluno: OWNER_ID, status: "aprovado", type: "individual", approvedAt },
      { _id: DESAFIO_ID, points: 30, difficulty: "dificil", certificatePosted: true }
    );

    expect(syncCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      occurredAt: approvedAt,
    });
    expect(validatePendingCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      desafioId: DESAFIO_ID,
      envioId: ENVIO_ID,
      validatedAt: approvedAt,
    });
  });

  it("valida novos cupons usando o certificado já aprovado individualmente pelo aluno", async () => {
    const approvedAt = new Date("2026-01-26T14:30:00.000Z");
    const certificateChallengeId = "6814f12ab3f34872f7558f60";
    const certificateSubmissionId = "6814f12ab3f34872f7558f61";

    getCertificateValidationSourcesByStudentIds.mockResolvedValue(
      new Map([[OWNER_ID, { desafioId: certificateChallengeId, envioId: certificateSubmissionId }]])
    );

    await generatePontuacoesForApprovedEnvio(
      { _id: ENVIO_ID, aluno: OWNER_ID, status: "aprovado", type: "individual", approvedAt },
      { _id: DESAFIO_ID, points: 30, difficulty: "dificil", certificatePosted: false }
    );

    expect(getCertificateValidationSourcesByStudentIds).toHaveBeenCalledWith([OWNER_ID]);
    expect(validatePendingCouponsForStudents).toHaveBeenCalledWith([OWNER_ID], {
      desafioId: certificateChallengeId,
      envioId: certificateSubmissionId,
      validatedAt: approvedAt,
    });
  });

  it("bloqueia nova pontuação quando a mesma evidência já pontuou o aluno no desafio", async () => {
    mockLean(EnvioDesafio.find, [
      {
        _id: "6814f12ab3f34872f7558f46",
        desafio: DESAFIO_ID,
        evidencias: [" https://exemplo.com/evidencia.pdf "],
        status: "aprovado",
      },
    ]);
    mockLean(Pontuacao.find, [{ aluno: OWNER_ID, desafio: DESAFIO_ID, envio: "6814f12ab3f34872f7558f46" }]);

    await expect(
      assertNoDuplicateEvidenceScore(
        {
          _id: ENVIO_ID,
          desafio: DESAFIO_ID,
          aluno: OWNER_ID,
          evidencias: ["https://exemplo.com/evidencia.pdf"],
        },
        { _id: DESAFIO_ID },
        [OWNER_ID]
      )
    ).rejects.toMatchObject({
      code: "DUPLICATE_EVIDENCE_SCORE",
      statusCode: 409,
      message: "Pontuação duplicada para a mesma evidência neste desafio.",
    });
  });

  it("bloqueia pontuação quando desafio recorrente excede limite de pontos no período", async () => {
    mockLean(Pontuacao.find, [{ aluno: OWNER_ID, pontos: 20 }]);

    await expect(
      assertRecurringScoreLimit(
        { _id: ENVIO_ID, aluno: OWNER_ID },
        {
          _id: DESAFIO_ID,
          points: 20,
          recorrencia: { enabled: true, periodo: "mensal", limitePontos: 30 },
        },
        [OWNER_ID],
        new Date("2026-01-15T10:00:00.000Z")
      )
    ).rejects.toMatchObject({
      code: "RECURRENCE_SCORE_LIMIT_EXCEEDED",
      statusCode: 409,
      message: "Limite de pontuação recorrente excedido para este desafio.",
    });

    expect(Pontuacao.find).toHaveBeenCalledWith({
      envio: { $ne: ENVIO_ID },
      desafio: DESAFIO_ID,
      aluno: { $in: [OWNER_ID] },
      createdAt: {
        $gte: new Date("2026-01-01T03:00:00.000Z"),
        $lt: new Date("2026-02-01T03:00:00.000Z"),
      },
    });
    expect(Pontuacao.create).not.toHaveBeenCalled();
  });
});
