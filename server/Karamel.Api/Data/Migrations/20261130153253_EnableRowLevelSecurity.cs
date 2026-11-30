using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Karamel.Api.Data.Migrations
{
    /// <summary>
    /// Turns on row level security for every table, with no policies, so no role other than
    /// the tables' owner can read or change a row. The server connects as the owner, which
    /// row level security does not apply to, so the server works as before.
    /// </summary>
    /// <remarks>
    /// Defense in depth for hosts that put a web API in front of the database: Supabase's Data
    /// API, for example, has reached tables in the public schema through public API roles.
    /// </remarks>
    public partial class EnableRowLevelSecurity : Migration
    {
        private static readonly string[] Tables = ["devices", "reminder_schedules", "\"__EFMigrationsHistory\""];

        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            foreach (var table in Tables)
                migrationBuilder.Sql($"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY;");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            foreach (var table in Tables)
                migrationBuilder.Sql($"ALTER TABLE {table} DISABLE ROW LEVEL SECURITY;");
        }
    }
}
