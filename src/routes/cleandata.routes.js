import { Router } from "express";
import { verifySuperAdmin } from "../../middlewares/superAdminMiddleware.js";
import { authorizeRoles } from "../../middlewares/role.middleware.js";
import {
    cancelRun,
    createCleanup,
    createOptimize,
    createPreview,
    explainBookingRetention,
    getCleanupSettings,
    getIndexInsights,
    getInsights,
    getRun,
    getStatus,
    getTenantInsights,
    getTenants,
    listRuns,
    saveCleanupSettings,
} from "../controllers/cleandata.controller.js";

// Super Admin only (staff accounts of the Super Admin portal are not allowed to delete data).
const router = Router();
router.use(verifySuperAdmin, authorizeRoles(["superAdmin"]));

router.route("/settings").get(getCleanupSettings).put(saveCleanupSettings);
router.get("/status", getStatus);
router.get("/insights", getInsights);
router.get("/insights/tenants", getTenantInsights);
router.get("/insights/indexes", getIndexInsights);
router.get("/tenants", getTenants);
router.get("/explain", explainBookingRetention);

router.post("/preview", createPreview);
router.post("/cleanup", createCleanup);
router.post("/optimize", createOptimize);

router.get("/runs", listRuns);
router.get("/runs/:id", getRun);
router.post("/runs/:id/cancel", cancelRun);

export default router;
