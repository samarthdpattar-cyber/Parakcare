# ParkCare – Location-Based Public Park Maintenance Complaint Management System

A secure, role-based civic complaint management system built with HTML, CSS, JavaScript, Node.js, Express.js, and SQLite.

## Key Features

- **Direct Authentication Entry:** Opens straight to `login.html` with separate **Citizen Login** and **Admin Login** portals.
- **Citizen Portal:** Register with phone number, submit complaints using controlled City & Area/Locality dropdowns, attach optional photographs, track status & history, receive admin updates, and manage profile.
- **Strict Area Admin Portal:** Each Administrator is assigned to one City and Area/Locality (created via secure CLI script). Admins can only view, manage, and generate reports for complaints inside their assigned locality.
- **Security:** `bcryptjs` password hashing, HTTP-only Express sessions verified against live SQLite records, role guards (`requireCitizen`, `requireAdmin`), login rate limiting, parameterized SQL queries, and strict image upload validation.

## Setup & Running (Windows PowerShell)

1. Install dependencies:
   ```powershell
   npm.cmd install
   ```
2. (Optional) Reset database cleanly to zero records:
   ```powershell
   npm.cmd run db:reset
   ```
3. Create an Area Administrator account:
   ```powershell
   npm.cmd run admin:create
   ```
4. Start the server:
   ```powershell
   npm.cmd start
   ```
5. Open `http://localhost:3000` in your browser.
