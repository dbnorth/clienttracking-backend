import { QueryTypes } from "sequelize";
import PDFDocument from "pdfkit";
import db from "../models/index.js";
import { getClientTenantScope } from "../authorization/tenantScope.js";

const sequelize = db.sequelize;
const Lookup = db.lookup;
const Organization = db.organization;
const Op = db.Sequelize.Op;

const DEMOGRAPHIC_FIELDS = {
  race: { column: "cl.raceId", type: "race", label: "Race" },
  ethnicity: { column: "cl.ethnicityId", type: "ethnicity", label: "Ethnicity" },
  gender: { column: "cl.genderId", type: "gender", label: "Gender" },
  initial_situation: { column: "cl.initialSituationId", type: "initial_situation", label: "Initial situation" },
};

/** Housing breakdowns for people helped (same population as demographic tables). */
const HOUSING_FIELDS = {
  housing_location: { column: "cl.housingLocationId", label: "Housing location" },
  housing_type: { column: "cl.housingTypeId", label: "Housing type" },
};

function formatDisplayDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return String(iso || "");
  const [, y, m, d] = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/) || [];
  return y ? `${m}-${d}-${y}` : iso;
}

function buildPdfBuffer(draw) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "LETTER" });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      draw(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Simple bordered table for PDFKit.
 * columns: [{ header, width, align? }]
 * rows: array of string arrays matching column count
 */
function drawPdfTable(doc, columns, rows, opts = {}) {
  const startX = opts.x ?? doc.page.margins.left;
  const rowHeight = opts.rowHeight ?? 20;
  const fontSize = opts.fontSize ?? 10;
  const pageBottom = doc.page.height - doc.page.margins.bottom;
  const tableWidth = columns.reduce((sum, c) => sum + c.width, 0);

  const ensureSpace = (needed) => {
    if (doc.y + needed > pageBottom) {
      doc.addPage();
    }
  };

  const drawRow = (cells, { header = false } = {}) => {
    ensureSpace(rowHeight + 2);
    const y = doc.y;
    let x = startX;
    if (header) {
      doc.save();
      doc.rect(startX, y, tableWidth, rowHeight).fill("#F0F0F0");
      doc.restore();
    }
    doc.rect(startX, y, tableWidth, rowHeight).stroke("#999999");
    x = startX;
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      if (i > 0) {
        doc
          .moveTo(x, y)
          .lineTo(x, y + rowHeight)
          .stroke("#999999");
      }
      const text = cells[i] == null ? "" : String(cells[i]);
      doc
        .fillColor("#000000")
        .font(header ? "Helvetica-Bold" : "Helvetica")
        .fontSize(fontSize)
        .text(text, x + 6, y + 5, {
          width: col.width - 12,
          align: col.align || "left",
          lineBreak: false,
          height: rowHeight - 6,
        });
      x += col.width;
    }
    doc.x = startX;
    doc.y = y + rowHeight;
  };

  drawRow(
    columns.map((c) => c.header),
    { header: true }
  );
  if (!rows.length) {
    drawRow(columns.map((_, i) => (i === 0 ? "(none)" : "")));
  } else {
    for (const row of rows) {
      drawRow(row);
    }
  }
  doc.x = startX;
  doc.font("Helvetica").fontSize(fontSize);
}

/** Every calendar day from fromStr to toStr inclusive (YYYY-MM-DD). */
function eachDateInRange(fromStr, toStr) {
  const out = [];
  const d = new Date(`${fromStr}T12:00:00`);
  const end = new Date(`${toStr}T12:00:00`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(end.getTime()) || d > end) {
    return out;
  }
  const cur = new Date(d);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

const exports = {};

/**
 * GET /stats/service-status-timeseries
 * Query: fromDate, toDate (YYYY-MM-DD), optional serviceProvidedIds (comma-separated ints).
 * Counts by date field presence (not current status): requestedDate → Requested, providedDate → Provided,
 * cancelledDate → Cancelled. A row may contribute to multiple series/days if multiple dates are set.
 */
exports.serviceStatusTimeseries = async (req, res) => {
  try {
    const fromDate = req.query.fromDate?.trim();
    const toDate = req.query.toDate?.trim();
    if (!fromDate || !toDate) {
      return res.status(400).send({ message: "fromDate and toDate are required (YYYY-MM-DD)." });
    }

    const scope = getClientTenantScope(req);
    if (scope.mode === "none") {
      const labels = eachDateInRange(fromDate, toDate);
      const zeros = labels.map(() => 0);
      return res.send({
        labels,
        datasets: [
          { label: "Requested", data: [...zeros], backgroundColor: "rgba(25, 108, 162, 0.75)" },
          { label: "Provided", data: [...zeros], backgroundColor: "rgba(71, 18, 29, 0.75)" },
          { label: "Cancelled", data: [...zeros], backgroundColor: "rgba(238, 80, 68, 0.75)" },
        ],
      });
    }

    const idParts = (req.query.serviceProvidedIds || "")
      .split(",")
      .map((s) => parseInt(String(s).trim(), 10))
      .filter((n) => !Number.isNaN(n) && n > 0);
    const serviceFilter = idParts.length > 0 ? ` AND cs.serviceProvidedId IN (${idParts.join(",")}) ` : "";

    let orgClause = "";
    const replacements = { fromDate, toDate };
    if (scope.mode === "scoped") {
      orgClause = " AND loc.organizationId = :orgId ";
      replacements.orgId = scope.organizationId;
    }

    const baseJoin = `
      FROM clientservices cs
      INNER JOIN clients cl ON cl.id = cs.clientId
      INNER JOIN locations loc ON loc.id = cl.intakeLocationId
      WHERE cs.serviceProvidedId IS NOT NULL
        ${orgClause}
        ${serviceFilter}
    `;
    const sql = `
      SELECT activityDate, status, cnt FROM (
        SELECT DATE(cs.requestedDate) AS activityDate, 'requested' AS status, COUNT(*) AS cnt
        ${baseJoin}
          AND cs.requestedDate IS NOT NULL
          AND cs.requestedDate BETWEEN :fromDate AND :toDate
        GROUP BY DATE(cs.requestedDate)
        UNION ALL
        SELECT DATE(cs.providedDate), 'provided', COUNT(*)
        ${baseJoin}
          AND cs.providedDate IS NOT NULL
          AND cs.providedDate BETWEEN :fromDate AND :toDate
        GROUP BY DATE(cs.providedDate)
        UNION ALL
        SELECT DATE(cs.cancelledDate), 'cancelled', COUNT(*)
        ${baseJoin}
          AND cs.cancelledDate IS NOT NULL
          AND cs.cancelledDate BETWEEN :fromDate AND :toDate
        GROUP BY DATE(cs.cancelledDate)
      ) AS combined
      ORDER BY activityDate ASC, status ASC
    `;

    const rows = await sequelize.query(sql, {
      replacements,
      type: QueryTypes.SELECT,
    });

    const labels = eachDateInRange(fromDate, toDate);
    const byDateStatus = new Map();
    for (const r of rows) {
      const d = r.activityDate instanceof Date ? r.activityDate.toISOString().slice(0, 10) : String(r.activityDate).slice(0, 10);
      const st = String(r.status || "").toLowerCase();
      const key = `${d}|${st}`;
      byDateStatus.set(key, (byDateStatus.get(key) || 0) + (Number(r.cnt) || 0));
    }

    const requested = [];
    const provided = [];
    const cancelled = [];
    for (const label of labels) {
      requested.push(byDateStatus.get(`${label}|requested`) ?? 0);
      provided.push(byDateStatus.get(`${label}|provided`) ?? 0);
      cancelled.push(byDateStatus.get(`${label}|cancelled`) ?? 0);
    }

    return res.send({
      labels,
      datasets: [
        { label: "Requested", data: requested, backgroundColor: "rgba(25, 108, 162, 0.75)" },
        { label: "Provided", data: provided, backgroundColor: "rgba(71, 18, 29, 0.75)" },
        { label: "Cancelled", data: cancelled, backgroundColor: "rgba(238, 80, 68, 0.75)" },
      ],
    });
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

/**
 * GET /stats/clients-added-timeseries
 * Query: fromDate, toDate (YYYY-MM-DD); optional initialSituationId, referralTypeId (positive ints).
 * Counts clients per calendar day by dateOfFirstContact (first contact / “date added”).
 */
exports.clientsAddedTimeseries = async (req, res) => {
  try {
    const fromDate = req.query.fromDate?.trim();
    const toDate = req.query.toDate?.trim();
    if (!fromDate || !toDate) {
      return res.status(400).send({ message: "fromDate and toDate are required (YYYY-MM-DD)." });
    }

    const parseOptionalPositiveInt = (val, fieldName) => {
      if (val == null || String(val).trim() === "") return null;
      const n = parseInt(String(val).trim(), 10);
      if (Number.isNaN(n) || n < 1) {
        return { error: `${fieldName} must be a positive integer when provided.` };
      }
      return { value: n };
    }
    const initialParsed = parseOptionalPositiveInt(req.query.initialSituationId, "initialSituationId");
    if (initialParsed?.error) return res.status(400).send({ message: initialParsed.error });
    const referralParsed = parseOptionalPositiveInt(req.query.referralTypeId, "referralTypeId");
    if (referralParsed?.error) return res.status(400).send({ message: referralParsed.error });
    const initialSituationId = initialParsed?.value ?? null;
    const referralTypeId = referralParsed?.value ?? null;

    const scope = getClientTenantScope(req);
    if (scope.mode === "none") {
      const labels = eachDateInRange(fromDate, toDate);
      const zeros = labels.map(() => 0);
      return res.send({
        labels,
        datasets: [
          {
            label: "New clients",
            data: [...zeros],
            backgroundColor: "rgba(71, 18, 29, 0.75)",
          },
        ],
      });
    }

    let orgClause = "";
    const replacements = { fromDate, toDate };
    if (scope.mode === "scoped") {
      orgClause = " AND loc.organizationId = :orgId ";
      replacements.orgId = scope.organizationId;
    }

    let lookupClauses = "";
    if (initialSituationId != null) {
      lookupClauses += " AND cl.initialSituationId = :initialSituationId ";
      replacements.initialSituationId = initialSituationId;
    }
    if (referralTypeId != null) {
      lookupClauses += " AND cl.referralTypeId = :referralTypeId ";
      replacements.referralTypeId = referralTypeId;
    }

    const sql = `
      SELECT DATE(cl.dateOfFirstContact) AS activityDate, COUNT(*) AS cnt
      FROM clients cl
      INNER JOIN locations loc ON loc.id = cl.intakeLocationId
      WHERE cl.dateOfFirstContact IS NOT NULL
        AND cl.dateOfFirstContact BETWEEN :fromDate AND :toDate
        ${orgClause}
        ${lookupClauses}
      GROUP BY DATE(cl.dateOfFirstContact)
      ORDER BY activityDate ASC
    `;

    const rows = await sequelize.query(sql, {
      replacements,
      type: QueryTypes.SELECT,
    });

    const labels = eachDateInRange(fromDate, toDate);
    const byDate = new Map();
    for (const r of rows) {
      const d =
        r.activityDate instanceof Date ? r.activityDate.toISOString().slice(0, 10) : String(r.activityDate).slice(0, 10);
      byDate.set(d, (byDate.get(d) || 0) + (Number(r.cnt) || 0));
    }

    const data = labels.map((label) => byDate.get(label) ?? 0);

    return res.send({
      labels,
      datasets: [
        {
          label: "New clients",
          data,
          backgroundColor: "rgba(71, 18, 29, 0.75)",
        },
      ],
    });
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

const SERVICE_COUNT_CHART_COLORS = [
  "rgba(71, 18, 29, 0.75)",
  "rgba(25, 108, 162, 0.75)",
  "rgba(238, 80, 68, 0.75)",
  "rgba(46, 125, 50, 0.75)",
  "rgba(123, 31, 162, 0.75)",
  "rgba(245, 124, 0, 0.75)",
];

/**
 * GET /stats/service-counts-timeseries
 * Query: fromDate, toDate (YYYY-MM-DD); optional serviceProvidedIds (comma-separated ints).
 * Aggregates service_counts.count by countDate (and by service when ids are provided).
 */
exports.serviceCountsTimeseries = async (req, res) => {
  try {
    const fromDate = req.query.fromDate?.trim();
    const toDate = req.query.toDate?.trim();
    if (!fromDate || !toDate) {
      return res.status(400).send({ message: "fromDate and toDate are required (YYYY-MM-DD)." });
    }

    const scope = getClientTenantScope(req);
    const labels = eachDateInRange(fromDate, toDate);
    if (scope.mode === "none") {
      const zeros = labels.map(() => 0);
      return res.send({
        labels,
        datasets: [
          {
            label: "Service counts (total)",
            data: [...zeros],
            backgroundColor: SERVICE_COUNT_CHART_COLORS[0],
          },
        ],
      });
    }

    const idParts = (req.query.serviceProvidedIds || "")
      .split(",")
      .map((s) => parseInt(String(s).trim(), 10))
      .filter((n) => !Number.isNaN(n) && n > 0);

    let orgClause = "";
    const replacements = { fromDate, toDate };
    if (scope.mode === "scoped") {
      orgClause = " AND loc.organizationId = :orgId ";
      replacements.orgId = scope.organizationId;
    }

    if (idParts.length === 0) {
      const sql = `
        SELECT DATE(sc.countDate) AS activityDate, SUM(sc.count) AS cnt
        FROM service_counts sc
        INNER JOIN locations loc ON loc.id = sc.locationId
        WHERE sc.countDate BETWEEN :fromDate AND :toDate
          ${orgClause}
        GROUP BY DATE(sc.countDate)
        ORDER BY activityDate ASC
      `;
      const rows = await sequelize.query(sql, {
        replacements,
        type: QueryTypes.SELECT,
      });
      const byDate = new Map();
      for (const r of rows) {
        const ad = r.activityDate ?? r.activitydate;
        const d = ad instanceof Date ? ad.toISOString().slice(0, 10) : String(ad).slice(0, 10);
        const cnt = Number(r.cnt ?? r.CNT) || 0;
        byDate.set(d, (byDate.get(d) || 0) + cnt);
      }
      const data = labels.map((label) => byDate.get(label) ?? 0);
      return res.send({
        labels,
        datasets: [
          {
            label: "All services (total)",
            data,
            backgroundColor: SERVICE_COUNT_CHART_COLORS[0],
          },
        ],
      });
    }

    const inList = idParts.join(",");
    const sql = `
      SELECT DATE(sc.countDate) AS activityDate, sc.serviceProvidedId AS sid, lk.value AS serviceLabel, SUM(sc.count) AS cnt
      FROM service_counts sc
      INNER JOIN locations loc ON loc.id = sc.locationId
      INNER JOIN lookups lk ON lk.id = sc.serviceProvidedId AND lk.type = 'service_provided'
      WHERE sc.countDate BETWEEN :fromDate AND :toDate
        ${orgClause}
        AND sc.serviceProvidedId IN (${inList})
      GROUP BY DATE(sc.countDate), sc.serviceProvidedId, lk.value
      ORDER BY activityDate ASC, sid ASC
    `;

    const rows = await sequelize.query(sql, {
      replacements,
      type: QueryTypes.SELECT,
    });

    const labelBySid = new Map();
    const byDateSid = new Map();
    for (const r of rows) {
      const ad = r.activityDate ?? r.activitydate;
      const d = ad instanceof Date ? ad.toISOString().slice(0, 10) : String(ad).slice(0, 10);
      const sid = Number(r.sid ?? r.SID);
      if (!Number.isNaN(sid)) {
        const lbl = r.serviceLabel ?? r.servicelabel;
        if (lbl != null && lbl !== "" && !labelBySid.has(sid)) {
          labelBySid.set(sid, String(lbl));
        }
        const key = `${d}|${sid}`;
        const cnt = Number(r.cnt ?? r.CNT) || 0;
        byDateSid.set(key, (byDateSid.get(key) || 0) + cnt);
      }
    }

    /** Raw SQL may omit labels (e.g. driver casing); selected services with no rows in range never appear in `rows`. */
    const lookupRows = await Lookup.findAll({
      where: { id: { [Op.in]: idParts }, type: "service_provided" },
      attributes: ["id", "value"],
    });
    for (const lk of lookupRows) {
      const id = Number(lk.id);
      const v = String(lk.value ?? "").trim();
      if (v) labelBySid.set(id, v);
    }

    const datasets = idParts.map((sid, idx) => {
      const data = labels.map((label) => byDateSid.get(`${label}|${sid}`) ?? 0);
      return {
        label: labelBySid.get(sid) || `Service ${sid}`,
        data,
        backgroundColor: SERVICE_COUNT_CHART_COLORS[idx % SERVICE_COUNT_CHART_COLORS.length],
      };
    });

    return res.send({ labels, datasets });
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

/**
 * GET /stats/organization-report-pdf
 * Query: fromDate, toDate (YYYY-MM-DD)
 * PDF: people helped total + Race / Ethnicity / Gender / Initial situation tables,
 * Housing location / Housing type for people served in period,
 * referral sources (clients with dateOfFirstContact in range by referral type),
 * referral agencies (people served in period by referring organization),
 * then requested/provided totals per service.
 * “Helped” / “served” = distinct clients with a providedDate in range.
 */
exports.organizationReportPdf = async (req, res) => {
  try {
    const fromDate = req.query.fromDate?.trim();
    const toDate = req.query.toDate?.trim();
    if (!fromDate || !toDate) {
      return res.status(400).send({ message: "fromDate and toDate are required (YYYY-MM-DD)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      return res.status(400).send({ message: "fromDate and toDate must be YYYY-MM-DD." });
    }
    if (fromDate > toDate) {
      return res.status(400).send({ message: "fromDate must be on or before toDate." });
    }

    const scope = getClientTenantScope(req);
    let orgClause = "";
    const replacements = { fromDate, toDate };
    if (scope.mode === "scoped") {
      orgClause = " AND loc.organizationId = :orgId ";
      replacements.orgId = scope.organizationId;
    }

    let organizationName = "All organizations";
    if (scope.mode === "scoped") {
      const org = await Organization.findByPk(scope.organizationId, { attributes: ["id", "name"] });
      organizationName = org?.name || `Organization #${scope.organizationId}`;
    } else if (scope.mode === "none") {
      organizationName = "No organization";
    }

    let peopleHelpedTotal = 0;
    /** @type {{ key: string, label: string, rows: { label: string, count: number }[] }[]} */
    const demographicSections = Object.entries(DEMOGRAPHIC_FIELDS).map(([key, meta]) => ({
      key,
      label: meta.label,
      rows: [],
    }));
    const housingSections = Object.entries(HOUSING_FIELDS).map(([key, meta]) => ({
      key,
      label: meta.label,
      rows: [],
    }));
    /** @type {{ label: string, count: number }[]} */
    let referralSourceRows = [];
    /** @type {{ label: string, count: number }[]} */
    let referralAgencyRows = [];
    let services = [];

    if (scope.mode !== "none") {
      const helpedBaseFrom = `
        FROM clients cl
        INNER JOIN locations loc ON loc.id = cl.intakeLocationId
        INNER JOIN clientservices cs ON cs.clientId = cl.id
        WHERE cs.providedDate IS NOT NULL
          AND cs.providedDate BETWEEN :fromDate AND :toDate
          ${orgClause}
      `;

      const helpedTotalRows = await sequelize.query(
        `SELECT COUNT(DISTINCT cl.id) AS cnt ${helpedBaseFrom}`,
        { replacements, type: QueryTypes.SELECT }
      );
      peopleHelpedTotal = Number(helpedTotalRows[0]?.cnt ?? helpedTotalRows[0]?.CNT) || 0;

      const loadHelpedBreakdown = async (columnExpr) => {
        const rows = await sequelize.query(
          `
          SELECT COALESCE(NULLIF(TRIM(lk.value), ''), 'Unknown') AS demoLabel, COUNT(DISTINCT cl.id) AS cnt
          FROM clients cl
          INNER JOIN locations loc ON loc.id = cl.intakeLocationId
          INNER JOIN clientservices cs ON cs.clientId = cl.id
          LEFT JOIN lookups lk ON lk.id = ${columnExpr}
          WHERE cs.providedDate IS NOT NULL
            AND cs.providedDate BETWEEN :fromDate AND :toDate
            ${orgClause}
          GROUP BY COALESCE(NULLIF(TRIM(lk.value), ''), 'Unknown')
          ORDER BY cnt DESC, demoLabel ASC
          `,
          { replacements, type: QueryTypes.SELECT }
        );
        return rows.map((r) => ({
          label: String(r.demoLabel ?? r.demolabel ?? "Unknown"),
          count: Number(r.cnt ?? r.CNT) || 0,
        }));
      };

      for (const section of demographicSections) {
        section.rows = await loadHelpedBreakdown(DEMOGRAPHIC_FIELDS[section.key].column);
      }
      for (const section of housingSections) {
        section.rows = await loadHelpedBreakdown(HOUSING_FIELDS[section.key].column);
      }

      const referralRows = await sequelize.query(
        `
        SELECT COALESCE(NULLIF(TRIM(lk.value), ''), 'Unknown') AS sourceLabel, COUNT(DISTINCT cl.id) AS cnt
        FROM clients cl
        INNER JOIN locations loc ON loc.id = cl.intakeLocationId
        LEFT JOIN lookups lk ON lk.id = cl.referralTypeId
        WHERE cl.dateOfFirstContact IS NOT NULL
          AND cl.dateOfFirstContact BETWEEN :fromDate AND :toDate
          ${orgClause}
        GROUP BY COALESCE(NULLIF(TRIM(lk.value), ''), 'Unknown')
        ORDER BY cnt DESC, sourceLabel ASC
        `,
        { replacements, type: QueryTypes.SELECT }
      );
      referralSourceRows = referralRows.map((r) => ({
        label: String(r.sourceLabel ?? r.sourcelabel ?? "Unknown"),
        count: Number(r.cnt ?? r.CNT) || 0,
      }));

      const agencyRows = await sequelize.query(
        `
        SELECT COALESCE(NULLIF(TRIM(ro.name), ''), 'Unknown') AS agencyLabel, COUNT(DISTINCT cl.id) AS cnt
        FROM clients cl
        INNER JOIN locations loc ON loc.id = cl.intakeLocationId
        INNER JOIN clientservices cs ON cs.clientId = cl.id
        LEFT JOIN referring_organizations ro ON ro.id = cl.organizationId
        WHERE cs.providedDate IS NOT NULL
          AND cs.providedDate BETWEEN :fromDate AND :toDate
          ${orgClause}
        GROUP BY COALESCE(NULLIF(TRIM(ro.name), ''), 'Unknown')
        ORDER BY cnt DESC, agencyLabel ASC
        `,
        { replacements, type: QueryTypes.SELECT }
      );
      referralAgencyRows = agencyRows.map((r) => ({
        label: String(r.agencyLabel ?? r.agencylabel ?? "Unknown"),
        count: Number(r.cnt ?? r.CNT) || 0,
      }));

      const serviceRows = await sequelize.query(
        `
        SELECT
          COALESCE(NULLIF(TRIM(lk.value), ''), CONCAT('Service ', cs.serviceProvidedId)) AS serviceLabel,
          SUM(CASE WHEN cs.requestedDate IS NOT NULL AND cs.requestedDate BETWEEN :fromDate AND :toDate THEN 1 ELSE 0 END) AS requestedCnt,
          SUM(CASE WHEN cs.providedDate IS NOT NULL AND cs.providedDate BETWEEN :fromDate AND :toDate THEN 1 ELSE 0 END) AS providedCnt
        FROM clientservices cs
        INNER JOIN clients cl ON cl.id = cs.clientId
        INNER JOIN locations loc ON loc.id = cl.intakeLocationId
        LEFT JOIN lookups lk ON lk.id = cs.serviceProvidedId AND lk.type = 'service_provided'
        WHERE cs.serviceProvidedId IS NOT NULL
          ${orgClause}
          AND (
            (cs.requestedDate IS NOT NULL AND cs.requestedDate BETWEEN :fromDate AND :toDate)
            OR (cs.providedDate IS NOT NULL AND cs.providedDate BETWEEN :fromDate AND :toDate)
          )
        GROUP BY cs.serviceProvidedId, COALESCE(NULLIF(TRIM(lk.value), ''), CONCAT('Service ', cs.serviceProvidedId))
        ORDER BY serviceLabel ASC
        `,
        { replacements, type: QueryTypes.SELECT }
      );
      services = serviceRows.map((r) => ({
        label: String(r.serviceLabel ?? r.servicelabel ?? "Service"),
        requested: Number(r.requestedCnt ?? r.requestedcnt) || 0,
        provided: Number(r.providedCnt ?? r.providedcnt) || 0,
      }));
    }

    const pdf = await buildPdfBuffer((doc) => {
      doc.fontSize(18).text("Organization statistics report", { align: "center" });
      doc.moveDown(0.5);
      doc.fontSize(12).text(organizationName, { align: "center" });
      doc
        .fontSize(10)
        .fillColor("#444")
        .text(`Date range: ${formatDisplayDate(fromDate)} – ${formatDisplayDate(toDate)}`, {
          align: "center",
        });
      doc.fillColor("#000");
      doc.moveDown(1.2);

      const left = doc.page.margins.left;
      const section = (title) => {
        doc.x = left;
        doc.fontSize(13).font("Helvetica-Bold").text(title, { underline: true, align: "left" });
        doc.moveDown(0.4);
        doc.x = left;
        doc.font("Helvetica").fontSize(10);
      };

      section("People helped");
      doc.text(`Total people helped: ${peopleHelpedTotal}`);
      doc.moveDown(0.6);

      for (const demo of demographicSections) {
        section(demo.label);
        drawPdfTable(
          doc,
          [
            { header: demo.label, width: 320, align: "left" },
            { header: "Count", width: 100, align: "right" },
          ],
          demo.rows.map((r) => [r.label, String(r.count)])
        );
        doc.moveDown(0.7);
      }

      for (const housing of housingSections) {
        section(housing.label);
        drawPdfTable(
          doc,
          [
            { header: housing.label, width: 320, align: "left" },
            { header: "Count", width: 100, align: "right" },
          ],
          housing.rows.map((r) => [r.label, String(r.count)])
        );
        doc.moveDown(0.7);
      }

      section("Referral sources");
      doc.text("Clients whose date of first contact falls in this period, by referral type.");
      doc.moveDown(0.3);
      drawPdfTable(
        doc,
        [
          { header: "Referral source", width: 320, align: "left" },
          { header: "Count", width: 100, align: "right" },
        ],
        referralSourceRows.map((r) => [r.label, String(r.count)])
      );
      doc.moveDown(0.7);

      section("Referral agencies");
      doc.text("People served in this period (service provided), by referring agency.");
      doc.moveDown(0.3);
      drawPdfTable(
        doc,
        [
          { header: "Referral agency", width: 320, align: "left" },
          { header: "Count", width: 100, align: "right" },
        ],
        referralAgencyRows.map((r) => [r.label, String(r.count)])
      );
      doc.moveDown(0.7);

      section("Services — requested and provided");
      drawPdfTable(
        doc,
        [
          { header: "Service", width: 280, align: "left" },
          { header: "Requested", width: 90, align: "right" },
          { header: "Provided", width: 90, align: "right" },
        ],
        services.map((s) => [s.label, String(s.requested), String(s.provided)])
      );

      doc.moveDown(1.5);
      doc.fontSize(8).fillColor("#666").text(`Generated ${new Date().toISOString()}`, { align: "center" });
    });

    const safeName = String(organizationName)
      .replace(/[^\w\-]+/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 40);
    const filename = `stats_${safeName}_${fromDate}_to_${toDate}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(pdf);
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

export default exports;
