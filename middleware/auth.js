import { jwtVerify } from "jose";
import { ObjectId } from "mongodb";

const ALLOWED_ROLES = new Set(["donor", "volunteer", "admin"]);
const ALLOWED_JWT_ALGORITHMS = ["HS256"];

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function getAuthBaseUrl() {
  return normalizeBaseUrl(process.env.BETTER_AUTH_URL);
}

function getJwtSecret() {
  const secret = String(process.env.JWT_SECRET || "").trim();
  return secret ? new TextEncoder().encode(secret) : null;
}

function buildUserLookupFilter(id) {
  const filters = [{ _id: id }, { id }];

  if (ObjectId.isValid(id)) {
    filters.unshift({ _id: new ObjectId(id) });
  }

  return { $or: filters };
}

function sendUnauthorized(res, message) {
  res.setHeader("WWW-Authenticate", "Bearer");
  return res.status(401).json({
    success: false,
    message,
  });
}

export function createAuthMiddleware({ usersCollection }) {
  if (!usersCollection) {
    throw new Error("Users collection is required for auth middleware");
  }

  async function verifyToken(req, res, next) {
    try {
      const authorization = req.headers?.authorization;

      if (typeof authorization !== "string" || !authorization.trim()) {
        return sendUnauthorized(res, "Authentication required");
      }

      const parts = authorization.trim().split(/\s+/);

      if (
        parts.length !== 2 ||
        !/^Bearer$/i.test(parts[0]) ||
        !parts[1]
      ) {
        return sendUnauthorized(res, "Invalid authorization header");
      }

      const baseUrl = getAuthBaseUrl();
      const jwtSecret = getJwtSecret();

      if (!baseUrl || !jwtSecret) {
        console.error(
          "Authentication configuration error: BETTER_AUTH_URL and JWT_SECRET must be set"
        );

        return res.status(500).json({
          success: false,
          message: "Authentication service is not configured",
        });
      }

      let payload;

      try {
        const verification = await jwtVerify(parts[1], jwtSecret, {
          issuer: baseUrl,
          audience: baseUrl,
          algorithms: ALLOWED_JWT_ALGORITHMS,
        });

        payload = verification.payload;
      } catch (error) {
        if (
          error?.code === "ERR_JWT_EXPIRED" ||
          error?.name === "JWTExpired"
        ) {
          return sendUnauthorized(res, "Token expired");
        }

        return sendUnauthorized(res, "Invalid token");
      }

      const subject =
        typeof payload?.sub === "string" ? payload.sub.trim() : "";

      if (!subject) {
        return sendUnauthorized(res, "Invalid token");
      }

      const user = await usersCollection.findOne(
        buildUserLookupFilter(subject)
      );

      if (!user) {
        return sendUnauthorized(res, "User no longer exists");
      }

      const userStatus =
        String(user.status || "active").trim().toLowerCase() === "blocked"
          ? "blocked"
          : "active";

      if (userStatus === "blocked") {
        return res.status(403).json({
          success: false,
          message: "Your account has been blocked",
        });
      }

      const rawRole = String(user.role || "donor").trim().toLowerCase();
      const role = ALLOWED_ROLES.has(rawRole) ? rawRole : "donor";

      req.user = {
        id: String(user._id ?? user.id ?? subject),
        name: String(user.name || ""),
        email: String(user.email || "").trim().toLowerCase(),
        role,
        status: userStatus,
      };

      next();
    } catch (error) {
      console.error("Authentication Middleware Error:", error);

      return res.status(500).json({
        success: false,
        message: "Internal Server Error",
      });
    }
  }

  function requireRoles(...roles) {
    const allowedRoles = new Set(roles.flat());

    return function verifyRole(req, res, next) {
      if (!req.user) {
        return sendUnauthorized(res, "Authentication required");
      }

      if (!allowedRoles.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: "Forbidden",
        });
      }

      next();
    };
  }

  const verifyAdmin = requireRoles("admin");
  const verifyVolunteer = requireRoles("volunteer", "admin");

  return {
    verifyToken,
    requireRoles,
    verifyAdmin,
    verifyVolunteer,
  };
}
