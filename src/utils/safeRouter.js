/**
 * Express 4 ignores a rejected promise from a route handler: the request hangs and
 * the rejection reaches the process, which used to stop the whole server. This sends
 * the error of every handler on the router to the normal error handler instead.
 */
const wrapHandler = (handler) => {
    if (typeof handler !== "function" || handler.length > 3) return handler;
    return function safeHandler(req, res, next) {
        try {
            const result = handler.call(this, req, res, next);
            if (result && typeof result.catch === "function") result.catch(next);
        } catch (error) {
            next(error);
        }
    };
};

export const withSafeHandlers = (router) => {
    for (const layer of router.stack) {
        for (const routeLayer of layer.route?.stack || []) {
            routeLayer.handle = wrapHandler(routeLayer.handle);
        }
    }
    return router;
};
