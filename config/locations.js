/**
 * Controlled City and Area/Locality catalog for ParkCare (Hubballi - HDMC).
 * Keeping this in one authoritative module prevents spelling mismatches
 * and enforces strict location-based admin access across backend and frontend.
 */

const LOCATIONS = {
  Hubballi: [
    'HDMC',
    'Vidyanagar',
    'Keshwapur',
    'Deshpande Nagar',
    'Gokul Road',
    'Unkal',
    'Navanagar',
    'Old Hubballi'
  ]
};

function getCities() {
  return Object.keys(LOCATIONS);
}

function isValidCityArea(city, area) {
  if (!city || !area) return false;
  const areas = LOCATIONS[city];
  return Array.isArray(areas) && areas.includes(area);
}

/**
 * Checks whether an authenticated Admin is authorized for a complaint's city & area.
 * HDMC is the Hubballi-Dharwad Municipal Corporation scope covering all areas within Hubballi.
 */
function canAdminAccessLocation(adminUser, complaintCity, complaintArea) {
  if (!adminUser || adminUser.role !== 'admin') return false;
  if (!isValidCityArea(adminUser.assigned_city, adminUser.assigned_area)) return false;
  if (complaintCity !== adminUser.assigned_city) return false;
  if (adminUser.assigned_city === 'Hubballi' && adminUser.assigned_area === 'HDMC') {
    return true;
  }
  return complaintArea === adminUser.assigned_area;
}

/**
 * Builds parameterized SQL WHERE clause for an Admin's assigned jurisdiction.
 */
function buildAdminLocationWhere(adminUser, tableAlias = '') {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  if (adminUser.assigned_city === 'Hubballi' && adminUser.assigned_area === 'HDMC') {
    return {
      clause: `${prefix}city = ?`,
      params: [adminUser.assigned_city]
    };
  }
  return {
    clause: `${prefix}city = ? AND ${prefix}area = ?`,
    params: [adminUser.assigned_city, adminUser.assigned_area]
  };
}

module.exports = {
  LOCATIONS,
  getCities,
  isValidCityArea,
  canAdminAccessLocation,
  buildAdminLocationWhere
};
