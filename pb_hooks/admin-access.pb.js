/// <reference path="../pb_data/types.d.ts" />

// Config.AdminAccess. The rules are in admin-access.js.
routerUse((e) => {
  const access = require(`${__hooks}/admin-access.js`);

  const ok = access.allowed({
    path: e.request.url.path,
    header: (name) => e.request.header.get(name) || "",
    superuser: e.hasSuperuserAuth(),
    superusersId: () => $app.findCachedCollectionByNameOrId("_superusers").id,
    readFile: (name) => toString($os.readFile(`${$app.dataDir()}/${name}`)),
  });
  if (ok) return e.next();

  throw new ForbiddenError(
    "The tDB admin UI only answers to this machine and its private network on this server."
  );
});
