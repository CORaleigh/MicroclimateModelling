/* Settings shared by the 2D (index.html) and 3D (3d.html) viewers. */
window.HEAT_CONFIG = {
  // City of Raleigh scene layers (3D viewer).
  buildingsUrl: 'https://tiles.arcgis.com/tiles/v400IkDOw1ad7Yad/arcgis/rest/services/Raleigh_3D_Buildings_2022/SceneServer',
  treesUrl: 'https://tiles.arcgis.com/tiles/v400IkDOw1ad7Yad/arcgis/rest/services/Raleigh_3D_Trees/SceneServer',

  // City ArcGIS sign-in (single sign-on), used for the live June 24 image
  // service and the 3D trees. Needs the client ID of an OAuth 2.0 app
  // registered in the City's ArcGIS Online org, with this site's
  // oauth-callback.html as a redirect URL. ArcGIS Online requires https; for
  // local testing run serve_https.py and register
  // https://localhost:8443/oauth-callback.html. The client ID is public (it
  // is not a secret); never put a client secret or token in this file.
  // Left empty, the SDK's username / password dialog is used instead, which
  // only works for ArcGIS built-in accounts, not SSO.
  arcgisAppId: 'K0oOfS7maweCHGcf',
  // The City org's own URL, so the sign-in page offers the City's SSO login.
  portalUrl: 'https://ral.maps.arcgis.com',
};
window.HEAT3D_CONFIG = window.HEAT_CONFIG;   // older name used by the 3D viewer
