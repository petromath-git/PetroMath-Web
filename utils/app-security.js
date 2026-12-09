const fs = require("fs");
const path = require("path");
const config = require("../config/app-config");
const rolePermissionsDao = require("../dao/role-permissions-dao");
const dateFormat = require("dateformat");

const publicDir = path.join(__dirname, "..", "public");

module.exports = {
    // 🔹 Middleware to enforce admin-only access
    isAdmin: () => {
        return (req, res, next) => {
            if (config.APP_CONFIGS.adminRoles.includes(req.user.Role)) {
                return next();
            }
            res.status(403).send('You do not have access to this page.');
        };
    },

    // 🔹 Middleware to enforce SuperUser-only access
    isSuperUser: () => {
        return (req, res, next) => {
            if (req.user && req.user.Role === 'SuperUser') {
                return next();
            }
            res.status(403).send('You do not have access to this page.');
        };
    },

    // 🔹 Menu-grant access: the user's role+location must have this menu code
    //    (Menu Management decides who gets a page, not hardcoded roles).
    hasMenu: (menuCode) => {
        return (req, res, next) => {
            if (module.exports.hasMenuChk(req.user, menuCode)) return next();
            res.status(403).send('You do not have access to this page.');
        };
    },

    // 🔹 Quick menu-grant check for internal use. SuperUser always passes.
    hasMenuChk: (user, menuCode) =>
        !!user && (user.Role === 'SuperUser' || (user.allowedMenus || []).includes(menuCode)),

    // 🔹 Same rule as web login: active only while effective_end_date is after today
    //    (Disable sets it to today; a missing end date counts as disabled).
    isAccountActive: (effectiveEndDate) => {
        if (!effectiveEndDate) return false;
        const endDate = effectiveEndDate instanceof Date
            ? dateFormat(effectiveEndDate, "yyyy-mm-dd")
            : String(effectiveEndDate).slice(0, 10);
        return endDate > dateFormat(new Date(), "yyyy-mm-dd");
    },

    // 🔹 Quick admin check for internal use
    isAdminChk: (user) => config.APP_CONFIGS.adminRoles.includes(user.Role),

    // 🔹 Which locations can this session see/act on? null = unrestricted (all locations).
    getAccessibleLocations: (user) => {
        if (user.Role === 'SuperUser') return null;
        if (user.Role === 'PowerUser') return user.assignedLocations || [];
        return [user.location_code];
    },

    // 🔹 Convenience check for a single target location
    canAccessLocation: (user, locationCode) => {
        const accessible = module.exports.getAccessibleLocations(user);
        return accessible === null || accessible.includes(locationCode);
    },

    // 🔹 Block customers from restricted routes
    isNotCustomer: () => {
        return (req, res, next) => {
            if (req.user && req.user.Role === 'Customer') {
                return res.status(403).send('Access Denied: Customers are not allowed to access this page.');
            }
            next();
        };
    },

    // 🔹 Permission-based access
    hasPermission: (permissionType) => {
        return async (req, res, next) => {
            try {
                const userRole = req.user?.Role;
                const userLocation = req.user?.location_code;
                if (!userRole || !userLocation) {
                    return res.status(403).send('Access Denied: Invalid user session.');
                }
                const hasPermission = await rolePermissionsDao.hasPermission(
                    userRole,
                    userLocation,
                    permissionType
                );
                if (hasPermission) return next();
                res.status(403).send(`Access Denied: You do not have permission for ${permissionType}.`);
            } catch (error) {
                console.error(`Error checking permission ${permissionType}:`, error);
                res.status(500).send('Internal server error while checking permissions.');
            }
        };
    },

    // 🔹 Admin roles pass outright; any other role passes if it holds the given
    //    permission at the session's location (e.g. MANAGE_GL_ACCOUNTING for an Auditor).
    isAdminOrPermission: (permissionType) => {
        return async (req, res, next) => {
            try {
                if (req.user && config.APP_CONFIGS.adminRoles.includes(req.user.Role)) {
                    return next();
                }
                if (await module.exports.userHasPermission(req.user, permissionType)) {
                    return next();
                }
                res.status(403).send('You do not have access to this page.');
            } catch (error) {
                console.error(`Error checking permission ${permissionType}:`, error);
                res.status(500).send('Internal server error while checking permissions.');
            }
        };
    },

    // 🔹 Non-middleware form of the same check, for views (e.g. canEdit flags)
    userHasPermission: async (user, permissionType) => {
        if (!user || !user.Role || !user.location_code) return false;
        return !!(await rolePermissionsDao.hasPermission(user.Role, user.location_code, permissionType));
    },

    // 🔹 Permission-based access — passes if the user has ANY of the given permissions
    hasAnyPermission: (permissionTypes) => {
        return async (req, res, next) => {
            try {
                const userRole = req.user?.Role;
                const userLocation = req.user?.location_code;
                if (!userRole || !userLocation) {
                    return res.status(403).send('Access Denied: Invalid user session.');
                }
                for (const permissionType of permissionTypes) {
                    const hasPermission = await rolePermissionsDao.hasPermission(
                        userRole,
                        userLocation,
                        permissionType
                    );
                    if (hasPermission) return next();
                }
                res.status(403).send(`Access Denied: You do not have permission for ${permissionTypes.join(' or ')}.`);
            } catch (error) {
                console.error(`Error checking permissions ${permissionTypes.join(', ')}:`, error);
                res.status(500).send('Internal server error while checking permissions.');
            }
        };
    },

   // 🔹 Global app hardening middleware
    secureApp: (app) => {
        // Hide Express fingerprint
        app.disable('x-powered-by');

        // Block directory browsing — but allow root "/"
        app.use((req, res, next) => {
            const requestedPath = path.join(publicDir, req.path);
            try {
                // Allow "/" and routes that aren't static directories
                if (
                    req.path !== "/" &&                // ✅ allow homepage
                    fs.existsSync(requestedPath) &&
                    fs.lstatSync(requestedPath).isDirectory()
                ) {
                    return res.status(403).render("403", { message: "Directory access is not allowed." });
                }
            } catch (_) {}
            next();
        });

        // Block disallowed extensions (prevent config/code leaks)
        app.use((req, res, next) => {
            const forbiddenPatterns = [
                /\.env$/, /\.git/, /\.sql$/, /\.bak$/, /\.zip$/, /\.json$/, /\.md$/, /\.yml$/, /\.yaml$/
            ];
            if (forbiddenPatterns.some((p) => p.test(req.path.toLowerCase()))) {
                return res.status(403).send("Forbidden file access");
            }
            next();
        });

        // Sanitize paths (prevent traversal attacks)
        app.use((req, res, next) => {
            if (req.path.includes("..")) {
                return res.status(400).send("Bad Request");
            }
            next();
        });
    }

};
