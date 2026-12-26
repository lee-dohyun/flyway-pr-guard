import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import javax.tools.ToolProvider;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.FlywayException;
import org.flywaydb.core.api.MigrationInfo;

/**
 * Prints what Flyway makes of the file names in recorded.tsv, in the format of that file:
 *
 *   files                             the versions Flyway finds, "-" for none, or "duplicate"
 *   files + more files [outOfOrder]   "runs" or "refused" when the second group is added to a
 *                                     database that has already run the first
 */
public class AskFlyway {
  public static void main(String[] args) throws Exception {
    for (String line : Files.readAllLines(Path.of(args[0]))) {
      String question = line.split("\t")[0];
      System.out.println(question + "\t" + (question.contains(" + ") ? order(question) : versions(question)));
    }
  }

  private static String versions(String question) throws Exception {
    Path root = Files.createTempDirectory("flyway");
    add(root, question);
    try (URLClassLoader loader = loader(root)) {
      List<String> found = new ArrayList<>();
      for (MigrationInfo migration : flyway(loader, UUID.randomUUID().toString(), false).info().all()) {
        found.add(String.valueOf(migration.getVersion()));
      }
      return found.isEmpty() ? "-" : String.join(",", found);
    } catch (FlywayException e) {
      if (e.getMessage().startsWith("Found more than one migration with version")) return "duplicate";
      throw e;
    }
  }

  private static String order(String question) throws Exception {
    boolean outOfOrder = question.endsWith(" outOfOrder");
    String[] groups = question.replace(" outOfOrder", "").split(" \\+ ");
    String database = UUID.randomUUID().toString();
    Path root = Files.createTempDirectory("flyway");
    add(root, groups[0]);
    try (URLClassLoader loader = loader(root)) {
      flyway(loader, database, outOfOrder).migrate();
    }
    add(root, groups[1]);
    try (URLClassLoader loader = loader(root)) {
      flyway(loader, database, outOfOrder).migrate();
      return "runs";
    } catch (FlywayException e) {
      return "refused";
    }
  }

  private static Flyway flyway(ClassLoader loader, String database, boolean outOfOrder) {
    return Flyway.configure(loader)
        .dataSource("jdbc:h2:mem:" + database + ";DB_CLOSE_DELAY=-1", "sa", "")
        .locations("classpath:db/migration")
        .outOfOrder(outOfOrder)
        .load();
  }

  private static URLClassLoader loader(Path root) throws Exception {
    return new URLClassLoader(new URL[] {root.toUri().toURL()}, AskFlyway.class.getClassLoader());
  }

  private static void add(Path root, String names) throws Exception {
    for (String name : Arrays.asList(names.split(" "))) {
      Path file = root.resolve("db/migration").resolve(name);
      Files.createDirectories(file.getParent());
      if (!name.endsWith(".java")) {
        Files.writeString(file, "select 1;\n");
        continue;
      }
      Path source = Files.createTempDirectory("source").resolve(name);
      Files.writeString(source, """
          package db.migration;
          public class %s extends org.flywaydb.core.api.migration.BaseJavaMigration {
            public void migrate(org.flywaydb.core.api.migration.Context context) {}
          }
          """.formatted(name.replace(".java", "")));
      int failed = ToolProvider.getSystemJavaCompiler()
          .run(null, null, null, "-cp", System.getProperty("java.class.path"), "-d", root.toString(), source.toString());
      if (failed != 0) throw new IllegalStateException("Could not compile " + name);
    }
  }
}
